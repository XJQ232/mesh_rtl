// Both public tops share the same library. Sampling occurs before each rising edge.
module mesh_tb;
  import mesh_scale_pkg::*;
  localparam int K = ($bits(a_packet_t)-172)/16;
  logic clk, rst_n;
  a_packet_t cube_a[0:1], gem_a[0:1];
  b_packet_t b_north[0:3];
  logic [1:0] cube_av, gem_av;
  logic [3:0] cube_bv, gem_bv;
  logic [3:0][7:0] dest;
  logic [7:0][31:0] cube_result;
  logic [3:0][31:0] gem_result;
  logic [7:0] cube_valid, cube_error, gem_error;
  logic [3:0] gem_valid;
  result_meta_t cube_meta[0:3], gem_meta[0:1];

  cube_scale_mesh #(.ROWS(2),.COLS(2),.TREES(2)) cube(
    .clk,.rst_n,.a_west(cube_a),.a_valid_west(cube_av),.b_north,.b_valid_north(cube_bv),
    .result(cube_result),.result_valid(cube_valid),.protocol_error(cube_error),.result_meta(cube_meta));
  gemmini_mesh #(.ROWS(2),.COLS(2),.TREES(2)) gem(
    .clk,.rst_n,.a_west(gem_a),.a_valid_west(gem_av),.b_north,.b_valid_north(gem_bv),
    .dest_north(dest),.result(gem_result),.result_valid(gem_valid),
    .protocol_error(gem_error),.result_meta(gem_meta));

  function automatic logic [31:0] fp32(input int n);
    // Exact positive integer results for the directed BF16 vectors.
    logic [31:0] bits;
    int shift;
    shift = 0;
    for (int i=0; i<16; i++) if (n >= (1<<i)) shift=i;
    bits = ((127+shift)<<23) | ((n<<(23-shift)) & 32'h7fffff);
    return bits;
  endfunction

  function automatic int expected_tag(input int delta);
    return 100*(delta/5)+delta%5;
  endfunction

  task automatic drive(input int t);
    int f, r, c, z;
    a_packet_t packet;
    cube_av=0; gem_av=0; cube_bv=0; gem_bv=0; dest=0;
    for (r=0;r<2;r++) begin cube_a[r]='0;gem_a[r]='0;end
    for (z=0;z<4;z++) b_north[z]='0;
    // Same operands on both architectures, staggered at different edges.
    // Panel 0 uses W0 and panel 1 uses W1, each with two activations.
    for (int p=0;p<2;p++) begin
      f=2+5*p;
      for (r=0;r<2;r++) begin
        for (int i=0;i<2;i++) begin
          if (t==f+r+i || t==f+8*r+i) begin
            packet='0;
            packet.family=2;
            packet.panel=p;
            packet.page=p[0];
            packet.tag=64'(100*p+i);
            packet.columns=i==0 ? 32'hf : 32'h7;
            packet.data={K{r==0 ? 16'h3f80 : 16'h4000}};
            if(t==f+r+i) begin cube_av[r]=1;cube_a[r]=packet;end
            if(t==f+8*r+i) begin gem_av[r]=1;gem_a[r]=packet;end
          end
        end
      end
      for (z=0;z<4;z++) begin
        c=z/2;
        if(t==f+c || t==f+c-1) begin
          b_north[z].panel=p;
          b_north[z].page=p[0];
          b_north[z].data={K{z[0] ? 16'h4000 : 16'h3f80}};
          gem_bv[z]=1;
          if(t==f+c) cube_bv[z]=1;
          else dest[z]=1;
        end
      end
    end
    // Isolated illegal north packet. No A is present.
    if(t==30) begin gem_bv[2]=1;dest[2]=2;end
  endtask

  initial begin
    clk=0;
    for(int t=0;t<36;t++) begin
      rst_n=t!=0 && t!=33;
      drive(t);
      #1;
      if(cube_error!=0 || gem_error!=(t==31 || t==32 ? 8'h04 : 8'h00))
        $fatal(1,"protocol error at %0d",t);
      $display("CYCLE %0d %h %h %h %h",t,cube_valid,gem_valid,cube_error,gem_error);
      for(int z=0;z<8;z++) begin
        int r,c,delta;
        r=z/4; c=(z%4)/2;
        delta=t-2-r-c-L;
        if(cube_valid[z]!=(delta==0 || delta==5 || (z%4!=3 && (delta==1 || delta==6))))
          $fatal(1,"Cube valid at %0d port %0d",t,z);
        if(cube_valid[z]) begin
          if(cube_result[z]!=fp32(K*(1+r)*(1+z%2)) ||
             cube_meta[z/2].tag!=64'(expected_tag(delta)))
            $fatal(1,"Cube result at %0d port %0d",t,z);
          $display("C %0d %h %h",z,cube_result[z],cube_meta[z/2]);
        end
      end
      for(int z=0;z<4;z++) begin
        int delta;
        delta=t-2-z/2-2*L;
        if(gem_valid[z]!=(delta==0 || delta==5 || (z!=3 && (delta==1 || delta==6))))
          $fatal(1,"Gemmini valid at %0d port %0d",t,z);
        if(gem_valid[z]) begin
          if(gem_result[z]!=fp32(3*K*(1+z%2)) ||
             gem_meta[z/2].tag!=64'(expected_tag(delta)))
            $fatal(1,"Gemmini result at %0d port %0d",t,z);
          $display("G %0d %h %h",z,gem_result[z],gem_meta[z/2]);
        end
      end
      clk=1; #1; clk=0; #1;
    end
    $display("PASS K=%0d",K);
    $finish;
  end
endmodule
