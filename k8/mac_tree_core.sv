// 128-bit operands with eight BF16 or FP16 lanes. k16 selects QMMA K8 here.
package narrow_mac_pkg;
  localparam logic [2:0] E4M3=0, E5M2=1, E3M2=2, E2M3=3, E2M1=4;
  typedef struct packed {
    logic nan, inf, neg;
    logic signed [9:0] exp;
    logic [3:0] sig;  // Binary point after bit 3: sig / 8.
  } operand_t;

  function automatic operand_t decode(input logic [7:0] bits,
                                      input logic [2:0] format);
    operand_t x;
    logic [4:0] exponent;
    logic [3:0] fraction;
    logic signed [9:0] bias;
    x = '0;
    case (format)
      E4M3: begin
        x.neg = bits[7]; exponent = {1'b0,bits[6:3]}; bias = 7;
        fraction = {1'b0,bits[2:0]};
        x.nan = (&bits[6:3]) && (&bits[2:0]);
      end
      E5M2: begin
        x.neg = bits[7]; exponent = bits[6:2]; bias = 15;
        fraction = {1'b0,bits[1:0],1'b0};
        x.nan = (&exponent) && (|bits[1:0]);
        x.inf = (&exponent) && !(|bits[1:0]);
      end
      E2M1: begin
        x.neg = bits[3]; exponent = {3'b0,bits[2:1]}; bias = 1;
        fraction = {1'b0,bits[0],2'b0};
      end
      default: begin
        x.nan = 1'b1;
        exponent = '0;
        fraction = '0;
        bias = '0;
      end
    endcase
    x.exp = ((exponent == 0) ? 10'sd1 : $signed({5'b0,exponent})) - bias;
    x.sig = {exponent != 0,fraction[2:0]};
    return x;
  endfunction

  function automatic operand_t decode_scale(input logic [7:0] bits,
                                             input logic ue4m3);
    operand_t x;
    if (ue4m3) return decode({1'b0,bits[6:0]}, E4M3);
    x = '0;
    x.nan = &bits;
    x.exp = $signed({2'b0,bits}) - 10'sd127;
    x.sig = 8;
    return x;
  endfunction

  function automatic logic signed [4:0] fp4_grid(input logic [3:0] bits);
    // FP4 is exactly representable on a grid of 1/2.
    logic signed [4:0] mag;
    case (bits[2:0])
      0: mag = 0;
      1: mag = 1;
      2: mag = 2;
      3: mag = 3;
      4: mag = 4;
      5: mag = 6;
      6: mag = 8;
      default: mag = 12;
    endcase
    return bits[3] ? -mag : mag;
  endfunction
endpackage

package unified_mac_pkg;
  localparam logic [1:0] QMMA = 0, OMMA = 1, BF16 = 2, FP16 = 3;
  localparam logic [1:0] CD_FP32 = 0, CD_FP16 = 1, CD_BF16 = 2;
  localparam int SUM_W = 49;

  typedef struct packed {
    logic signed [9:0] exponent;
    logic [33:0] magnitude;  // Significand on a 2^-23 grid.
    logic neg, nan, inf;
  } term_t;
  typedef struct packed {
    logic signed [9:0] exp;
    logic [10:0] sig;
    logic nan, inf, neg;
  } wide_operand_t;

  function automatic wide_operand_t decode_wide(input logic [15:0] bits,
                                                input logic half);
    wide_operand_t x;
    logic [7:0] e;
    logic [9:0] f;
    logic special;
    e = half ? {3'b0,bits[14:10]} : bits[14:7];
    f = half ? bits[9:0] : {bits[6:0],3'b000};
    special = half ? (&e[4:0]) : (&e);
    x.exp = $signed({2'b0,(e == 0 ? 8'd1 : e)}) -
            (half ? 10'sd15 : 10'sd127);
    x.sig = {e != 0,f};
    x.nan = special && (|f);
    x.inf = special && !(|f);
    x.neg = bits[15];
    return x;
  endfunction

  function automatic term_t term_product(input wide_operand_t a, b,
                                         input logic [33:0] magnitude,
                                         input logic signed [9:0] scale_exp, zero_exp,
                                         input logic scale_nan);
    term_t t;
    logic zero;
    zero = a.sig == 0 || b.sig == 0;
    t.magnitude = magnitude;
    t.neg = a.neg ^ b.neg;
    t.inf = (a.inf || b.inf) && !zero;
    t.nan = a.nan || b.nan || ((a.inf || b.inf) && zero) || scale_nan;
    t.exponent = (zero || t.inf || t.nan) ? zero_exp : a.exp + b.exp + scale_exp;
    return t;
  endfunction
endpackage

module mpu_pipeline_reg #(
  parameter int WIDTH = 32,
  parameter int DEPTH = 1
) (
  input logic clk, rst_n, in_valid,
  input logic [WIDTH-1:0] in_data,
  output logic out_valid,
  output logic [WIDTH-1:0] out_data
);
  if (DEPTH == 0) begin : g_bypass
    // Clock/reset are used only by the registered elaboration branch.
    wire unused_clock = &{1'b0, clk, rst_n};
    assign out_data = in_data;
    assign out_valid = in_valid;
  end else begin : g_pipe
    logic [DEPTH-1:0] valid_q;
    logic [WIDTH-1:0] data_q [0:DEPTH-1];
    always_ff @(posedge clk or negedge rst_n) begin
      if (!rst_n) begin
        valid_q <= '0;
        for (int i = 0; i < DEPTH; i++) data_q[i] <= '0;
      end else begin
        valid_q[0] <= in_valid;
        data_q[0] <= in_data;
        for (int i = 1; i < DEPTH; i++) begin
          valid_q[i] <= valid_q[i-1];
          data_q[i] <= data_q[i-1];
        end
      end
    end
    assign out_valid = valid_q[DEPTH-1];
    assign out_data = data_q[DEPTH-1];
  end
endmodule

module unified_mac_data_reg #(
  parameter int WIDTH = 32,
  parameter int DEPTH = 1
) (
  input logic clk,
  input logic [WIDTH-1:0] in_data,
  output logic [WIDTH-1:0] out_data
);
  if (DEPTH == 0) begin : g_wire
    assign out_data = in_data;
  end else begin : g_pipe
    logic [WIDTH-1:0] data_q [0:DEPTH-1];
    always_ff @(posedge clk) begin
      data_q[0] <= in_data;
      for (int i=1; i<DEPTH; i++) data_q[i] <= data_q[i-1];
    end
    assign out_data = data_q[DEPTH-1];
  end
endmodule

module unified_mac_encode #(
  parameter bit WIDE = 0
) (
  input logic signed [unified_mac_pkg::SUM_W-1:0] total,
  input logic signed [9:0] anchor,
  input logic [1:0] cd_format,
  input logic nan, pos_inf, neg_inf,
  output logic [31:0] result
);
  import unified_mac_pkg::*;
  localparam int SH_W = $clog2(SUM_W+1);
  logic negative, half, bfloat, guard_bit, sticky_bit, carry;
  logic [SUM_W-1:0] magnitude, shifted, reverse_bits, discarded;
  logic [SH_W-1:0] leading;
  logic signed [10:0] exponent, emin, emax, bias, frac_bits, shift;
  logic [11:0] rounded;
  logic [10:0] sig_short;
  logic [7:0] biased;

  always_comb begin
    half = cd_format == CD_FP16;
    bfloat = WIDE && cd_format == CD_BF16;
    negative = total[SUM_W-1];
    magnitude = negative ? $unsigned(-total) : $unsigned(total);
    leading = '0;
    for (int i = 0; i < SUM_W; i++)
      if (magnitude[i]) leading = SH_W'(i);

    bias = half ? 11'sd15 : 11'sd127;
    emin = 11'sd1 - bias;
    emax = bias;
    frac_bits = half ? 11'sd10 : bfloat ? 11'sd7 : 11'sd23;
    exponent = 11'(anchor) - 11'sd35 + $signed(11'(leading));
    shift = (exponent >= emin) ? $signed(11'(leading)) - frac_bits :
                                 11'sd35 + emin - frac_bits - 11'(anchor);
    shifted = '0;
    if (shift >= 0 && shift < 11'(SUM_W)) shifted = magnitude >> SH_W'(shift);
    if (shift < 0) shifted = magnitude << SH_W'(-shift);

    for (int i = 0; i < SUM_W; i++) reverse_bits[SUM_W-1-i] = magnitude[i];
    discarded = '0;
    if (shift > 0 && shift <= 11'(SUM_W))
      discarded = reverse_bits >> SH_W'(11'(SUM_W) - shift);
    guard_bit = discarded[0];
    sticky_bit = |discarded[SUM_W-1:1];
    sig_short = half ? shifted[10:0] : {3'b0,shifted[7:0]};
    rounded = {1'b0,sig_short} + 12'(guard_bit && (sticky_bit || shifted[0]));
    carry = (half && rounded[11]) || (bfloat && rounded[8]);
    biased = 8'(exponent + bias + 11'(carry));

    result = '0;
    if (nan || (pos_inf && neg_inf))
      result = half ? 32'h00007fff : bfloat ? 32'h7fff0000 : 32'h7fffffff;
    else if (pos_inf || neg_inf)
      result = half ? {16'b0,neg_inf,5'h1f,10'b0} :
               bfloat ? {neg_inf,8'hff,7'b0,16'b0} : {neg_inf,8'hff,23'b0};
    else if (magnitude != 0) begin
      if (exponent > emax || (exponent == emax && carry))
        result = half ? {16'b0,negative,5'h1f,10'b0} :
                 bfloat ? {negative,8'hff,7'b0,16'b0} : {negative,8'hff,23'b0};
      else if (exponent >= emin)
        result = half ? {16'b0,negative,biased[4:0],rounded[9:0]} :
                 bfloat ? {negative,biased,rounded[6:0],16'b0} :
                          {negative,biased,shifted[22:0]};
      else if (half && rounded != 0)
        result = {16'b0,negative,4'b0,rounded[10:0]};
      else if (bfloat && rounded != 0)
        result = {negative,7'b0,rounded[7:0],16'b0};
      else if (!(half || bfloat) && shifted != 0)
        result = {negative,8'b0,shifted[22:0]};
    end
  end
endmodule

package unified_mac_stage_pkg;
  import narrow_mac_pkg::*;
  import unified_mac_pkg::*;
  localparam int LANES = 16;
  localparam int GROUPS = 2;
  localparam int PARTS = 4;
  typedef struct packed {
    term_t c_term;
    logic [1:0] cd;
    logic omma;
  } control_t;
  typedef struct packed {
    control_t control;
    wide_operand_t [LANES-1:0] x, y;
    logic [LANES-1:0] active;
    logic signed [9:0] scale_exp, zero_exp;
    logic scale_nan;
    logic [GROUPS-1:0][15:0][8:0] fp4_products;
    operand_t [GROUPS-1:0] alpha, beta;
  } decoded_t;
  typedef struct packed {
    logic signed [12:0] exact_sum;
    logic [7:0] scale_sig;
    logic signed [9:0] scale_exp;
    logic nonzero, scale_nan;
  } group_t;
  typedef struct packed {
    control_t control;
    term_t [LANES-1:0] product;
    group_t [GROUPS-1:0] group_data;
  } products_t;
  typedef struct packed {
    logic [1:0] cd;
    logic omma, nan, pos_inf, neg_inf;
    logic signed [9:0] anchor;
  } metadata_t;
  typedef struct packed {
    control_t control;
    term_t [LANES-1:0] product;
  } terms_t;
  typedef struct packed {
    metadata_t meta;
    term_t [LANES:0] term;
  } anchored_t;
  typedef struct packed {
    metadata_t meta;
    logic [LANES:0][SUM_W-1:0] aligned;
  } alignment_t;
  typedef struct packed {
    metadata_t meta;
    logic [PARTS:0][SUM_W-1:0] partial;
  } partials_t;
  typedef struct packed {
    metadata_t meta;
    logic signed [SUM_W-1:0] total;
  } sum_t;
endpackage

module unified_mac_classify #(parameter bit WIDE = 0) (
  input logic [127:0] a, b,
  input logic [31:0] c, scale_a, scale_b,
  input logic [1:0] family, cd_format,
  input logic [2:0] format_a, format_b,
  input logic k16, scaled, block16, ue4m3,
  output unified_mac_stage_pkg::decoded_t s0
);
  import narrow_mac_pkg::*;
  import unified_mac_pkg::*;
  import unified_mac_stage_pkg::*;

  logic wide, half_in, omma, scale_qmma;
  logic [1:0] cd;
  logic [7:0] c_exp;
  logic [22:0] c_frac;
  logic signed [9:0] zero_exp;
  operand_t qmma_alpha, qmma_beta;

  assign omma = family == OMMA;
  assign wide = WIDE && family[1];
  assign half_in = WIDE && family == FP16;
  assign scale_qmma = !omma && !wide && scaled;
  assign cd = (omma || scale_qmma) ? CD_FP32 :
              (cd_format == CD_BF16 && !wide) ? CD_FP32 : cd_format;
  assign qmma_alpha = decode_scale(scale_a[7:0], 0);
  assign qmma_beta = decode_scale(scale_b[7:0], 0);
  assign s0.scale_exp = scale_qmma ? qmma_alpha.exp + qmma_beta.exp : 10'sd0;
  assign s0.scale_nan = scale_qmma && (qmma_alpha.nan || qmma_beta.nan);
  assign zero_exp = omma ? -10'sd139 : cd == CD_FP16 ? -10'sd21 : -10'sd133;
  assign s0.zero_exp = zero_exp;
  assign s0.control.cd = cd;
  assign s0.control.omma = omma;

  always_comb begin
    term_t addend;
    logic special;
    c_exp = cd == CD_FP16 ? {3'b0,c[14:10]} : c[30:23];
    c_frac = cd == CD_FP16 ? {c[9:0],13'b0} :
             cd == CD_BF16 ? {c[22:16],16'b0} : c[22:0];
    special = cd == CD_FP16 ? (&c_exp[4:0]) : (&c_exp);
    addend = '0;
    addend.neg = cd == CD_FP16 ? c[15] : c[31];
    addend.magnitude = {10'b0,c_exp != 0,c_frac};
    addend.nan = special && (|c_frac);
    addend.inf = special && !(|c_frac);
    addend.exponent = (addend.magnitude == 0 || special) ? zero_exp :
      $signed({2'b0,(c_exp == 0 ? 8'd1 : c_exp)}) -
      (cd == CD_FP16 ? 10'sd15 : 10'sd127);
    s0.control.c_term = addend;
  end

  for (genvar i=0; i<LANES; i++) begin : g_lane
    operand_t a8, b8;
    assign a8 = decode(a[i*8+:8], format_a);
    assign b8 = decode(b[i*8+:8], format_b);
    if (WIDE && i<8) begin : g_shared_fp16
      assign s0.x[i] = wide ? decode_wide(a[i*16+:16], half_in) :
                       {a8.exp,a8.sig,7'b0,a8.nan,a8.inf,a8.neg};
      assign s0.y[i] = wide ? decode_wide(b[i*16+:16], half_in) :
                       {b8.exp,b8.sig,7'b0,b8.nan,b8.inf,b8.neg};
    end else begin : g_narrow
      assign s0.x[i] = {a8.exp,a8.sig,7'b0,a8.nan,a8.inf,a8.neg};
      assign s0.y[i] = {b8.exp,b8.sig,7'b0,b8.nan,b8.inf,b8.neg};
    end
    assign s0.active[i] = !omma && (i<8 || (!wide && (!k16 || scale_qmma)));
  end

  for (genvar g=0; g<GROUPS; g++) begin : g_fp4
    logic [7:0] sa, sb;
    assign sa = block16 ? scale_a[g*8+:8] : scale_a[(g/2)*8+:8];
    assign sb = block16 ? scale_b[g*8+:8] : scale_b[(g/2)*8+:8];
    assign s0.alpha[g] = decode_scale(sa, block16 && ue4m3);
    assign s0.beta[g] = decode_scale(sb, block16 && ue4m3);

    for (genvar i=0; i<16; i++) begin : g_pair
      assign s0.fp4_products[g][i] =
          fp4_grid(a[(16*g+i)*4+:4]) * fp4_grid(b[(16*g+i)*4+:4]);
    end
  end
endmodule

module unified_mac_product #(parameter bit WIDE = 0) (
  input unified_mac_stage_pkg::decoded_t q0,
  output unified_mac_stage_pkg::products_t s1
);
  import narrow_mac_pkg::*;
  import unified_mac_pkg::*;
  import unified_mac_stage_pkg::*;

  for (genvar i=0; i<LANES; i++) begin : g_product
    wide_operand_t x, y;
    logic [33:0] magnitude;
    if (WIDE && i<8) begin : g_shared_fp16
      logic [21:0] product;
      assign product = x.sig * y.sig;
      assign magnitude = {9'b0,product,3'b0};
    end else begin : g_narrow
      logic [7:0] product;
      assign product = x.sig[10:7] * y.sig[10:7];
      assign magnitude = {9'b0,product,17'b0};
    end
    assign x = q0.x[i];
    assign y = q0.y[i];
    assign s1.product[i] = q0.active[i] ?
        term_product(x, y, magnitude, q0.scale_exp, q0.zero_exp, q0.scale_nan) :
        {10'sh200,34'b0,3'b0};
  end

  for (genvar g=0; g<GROUPS; g++) begin : g_fp4
    operand_t alpha, beta;
    logic signed [12:0] tree [1:31];
    logic [15:0] active;
    always_comb begin
      for (int i=0; i<16; i++) begin
        tree[16+i] = 13'($signed(q0.fp4_products[g][i]));
        active[i] = tree[16+i] != 0;
      end
      for (int i=15; i>=1; i--) tree[i] = tree[2*i] + tree[2*i+1];
      s1.group_data[g] = {tree[1],8'(alpha.sig * beta.sig),10'(alpha.exp + beta.exp),
                          |active,alpha.nan || beta.nan};
    end
    assign alpha = q0.alpha[g];
    assign beta = q0.beta[g];
  end

  assign s1.control = q0.control;
endmodule

module unified_mac_scale (
  input unified_mac_stage_pkg::products_t q1,
  output unified_mac_stage_pkg::terms_t s2
);
  import unified_mac_pkg::*;
  import unified_mac_stage_pkg::*;

  for (genvar g=0; g<GROUPS; g++) begin : g_scale
    group_t group_q;
    logic signed [20:0] scaled_sum;
    logic [20:0] abs_sum;
    term_t omma_term;
    assign group_q = q1.group_data[g];
    assign scaled_sum = group_q.exact_sum * $signed({1'b0,group_q.scale_sig});
    assign abs_sum = scaled_sum[20] ? $unsigned(-scaled_sum) : $unsigned(scaled_sum);
    assign omma_term.exponent = group_q.nonzero && group_q.scale_sig != 0 ?
                                group_q.scale_exp : -10'sd139;
    assign omma_term.magnitude = {abs_sum[18:0], 15'b0};
    assign omma_term.neg = scaled_sum[20];
    assign omma_term.nan = group_q.scale_nan;
    assign omma_term.inf = 0;
    assign s2.product[g] = q1.control.omma ? omma_term : q1.product[g];
  end
  for (genvar i=GROUPS; i<LANES; i++) begin : g_passthrough
    assign s2.product[i] = q1.product[i];
  end

  assign s2.control = q1.control;
endmodule

module unified_mac_max_exp (
  input unified_mac_stage_pkg::terms_t q2,
  output unified_mac_stage_pkg::anchored_t s3
);
  import unified_mac_pkg::*;
  import unified_mac_stage_pkg::*;

  logic signed [9:0] max_exp [1:2*LANES-1];
  logic [LANES:0] nans, pos_infs, neg_infs;
  always_comb begin
    for (int i=0; i<LANES; i++) max_exp[LANES+i] = q2.product[i].exponent;
    for (int i=LANES-1; i>=1; i--)
      max_exp[i] = max_exp[2*i] > max_exp[2*i+1] ? max_exp[2*i] : max_exp[2*i+1];
  end
  assign s3.term = {q2.control.c_term,q2.product};
  assign s3.meta.anchor = max_exp[1] > $signed(q2.control.c_term.exponent) ?
                          max_exp[1] : q2.control.c_term.exponent;
  assign s3.meta.cd = q2.control.cd;
  assign s3.meta.omma = q2.control.omma;
  assign s3.meta.nan = |nans;
  assign s3.meta.pos_inf = |pos_infs;
  assign s3.meta.neg_inf = |neg_infs;

  for (genvar i=0; i<=LANES; i++) begin : g_status
    term_t status_term;
    if (i == LANES) assign status_term = q2.control.c_term;
    else assign status_term = q2.product[i];
    assign nans[i] = status_term.nan;
    assign pos_infs[i] = status_term.inf && !status_term.neg;
    assign neg_infs[i] = status_term.inf && status_term.neg;
  end
endmodule

module unified_mac_align (
  input unified_mac_stage_pkg::anchored_t q3,
  output unified_mac_stage_pkg::alignment_t s4
);
  import unified_mac_pkg::*;
  import unified_mac_stage_pkg::*;

  assign s4.meta = q3.meta;

  for (genvar i=0; i<=LANES; i++) begin : g_align
    logic [9:0] delta;
    logic [45:0] shifted, truncated;
    term_t source_term;
    assign source_term = q3.term[i];
    assign delta = 10'(q3.meta.anchor - source_term.exponent);
    if (i<GROUPS || i==LANES) begin : g_dual_precision
      assign shifted = delta < 46 ? ({source_term.magnitude,12'b0} >> delta[5:0]) : '0;
      // F=25 truncation is per term. Put its result on the shared F=35 grid.
      assign truncated = q3.meta.omma ? shifted : {shifted[45:10],10'b0};
    end else begin : g_f25
      logic [26:0] f25;
      assign f25 = delta < 27 ? ({source_term.magnitude[24:0],2'b0} >> delta[4:0]) : '0;
      assign truncated = {9'b0,f25,10'b0};
    end
    assign s4.aligned[i] = source_term.neg ? -SUM_W'(truncated) : SUM_W'(truncated);
  end
endmodule

module unified_mac_group_sum (
  input unified_mac_stage_pkg::alignment_t q4,
  output unified_mac_stage_pkg::partials_t s5
);
  import unified_mac_stage_pkg::*;

  for (genvar g=0; g<PARTS; g++) begin : g_partial
    localparam int I = g*4;
    assign s5.partial[g] = (q4.aligned[I] + q4.aligned[I+1]) +
                          (q4.aligned[I+2] + q4.aligned[I+3]);
  end
  assign s5.partial[PARTS] = q4.aligned[LANES];
  assign s5.meta = q4.meta;
endmodule

module unified_mac_reduce (
  input unified_mac_stage_pkg::partials_t q5,
  output unified_mac_stage_pkg::sum_t s6
);
  import unified_mac_pkg::*;
  import unified_mac_stage_pkg::*;

  logic [SUM_W-1:0] reduce_tree [1:2*PARTS-1];
  always_comb begin
    for (int i=0; i<PARTS; i++) reduce_tree[PARTS+i] = q5.partial[i];
    for (int i=PARTS-1; i>=1; i--) reduce_tree[i] = reduce_tree[2*i] + reduce_tree[2*i+1];
  end
  assign s6.total = reduce_tree[1] + q5.partial[PARTS];
  assign s6.meta = q5.meta;
endmodule

module mac_tree_core #(
  parameter bit WIDE = 1,
  parameter int P0=0, P1=0, P2=0, P3=3, P4=1, P5=1, P6=2, P7=1
) (
  input logic clk, rst_n, in_valid,
  input logic [127:0] a, b,
  input logic [31:0] c, scale_a, scale_b,
  input logic [1:0] family, cd_format,
  input logic [2:0] format_a, format_b,
  input logic k16, scaled, block16, ue4m3,
  output logic out_valid,
  output logic [31:0] result
);
  import unified_mac_stage_pkg::*;

  decoded_t s0, q0;
  products_t s1, q1;
  terms_t s2, q2;
  anchored_t s3, q3;
  alignment_t s4, q4;
  partials_t s5, q5;
  sum_t s6, q6;
  logic [31:0] s7;
  unified_mac_classify #(.WIDE(WIDE)) u_s0
    (.a,.b,.c,.scale_a,.scale_b,.family,.cd_format,.format_a,.format_b,
     .k16,.scaled,.block16,.ue4m3,.s0);
  unified_mac_product #(.WIDE(WIDE)) u_s1 (.q0,.s1);
  unified_mac_scale u_s2 (.q1,.s2);
  unified_mac_max_exp u_s3 (.q2,.s3);
  unified_mac_align u_s4 (.q3,.s4);
  unified_mac_group_sum u_s5 (.q4,.s5);
  unified_mac_reduce u_s6 (.q5,.s6);
  unified_mac_encode #(.WIDE(WIDE)) u_s7
    (.total(q6.total),.anchor(q6.meta.anchor),.cd_format(q6.meta.cd),.nan(q6.meta.nan),
     .pos_inf(q6.meta.pos_inf),.neg_inf(q6.meta.neg_inf),.result(s7));

  unified_mac_data_reg #(.WIDTH($bits(s0)),.DEPTH(P0)) p0
    (.clk,.in_data(s0),.out_data(q0));
  unified_mac_data_reg #(.WIDTH($bits(s1)),.DEPTH(P1)) p1
    (.clk,.in_data(s1),.out_data(q1));
  unified_mac_data_reg #(.WIDTH($bits(s2)),.DEPTH(P2)) p2
    (.clk,.in_data(s2),.out_data(q2));

  unified_mac_data_reg #(.WIDTH($bits(s3)),.DEPTH(P3)) p3
    (.clk,.in_data(s3),.out_data(q3));
  unified_mac_data_reg #(.WIDTH($bits(s4)),.DEPTH(P4)) p4
    (.clk,.in_data(s4),.out_data(q4));
  unified_mac_data_reg #(.WIDTH($bits(s5)),.DEPTH(P5)) p5
    (.clk,.in_data(s5),.out_data(q5));
  unified_mac_data_reg #(.WIDTH($bits(s6)),.DEPTH(P6)) p6
    (.clk,.in_data(s6),.out_data(q6));
  unified_mac_data_reg #(.WIDTH(32),.DEPTH(P7)) p7
    (.clk,.in_data(s7),.out_data(result));

  // Reset cancels transactions through the valid pipe. Payload bits are observable
  // only when out_valid is asserted, so their registers can retime without reset.
  mpu_pipeline_reg #(.WIDTH(1),.DEPTH(P0+P1+P2+P3+P4+P5+P6+P7)) u_valid
    (.clk,.rst_n,.in_valid,.in_data(1'b0),.out_valid,.out_data());
endmodule
