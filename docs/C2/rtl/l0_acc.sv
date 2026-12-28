`timescale 1ns/1ps
// Keep fp32_pipe as a separate retiming region. No enables or resets in
// this region. l0_acc exclusively owns the valid, address and hazard logic.
module fp32_pipe(input wire clk,input wire [31:0] a,b,output reg [31:0] z);
 reg [31:0] x,y,s1,s2;
 wire [31:0] add_result;
 CW_fp_add #(.sig_width(23),.exp_width(8),.ieee_compliance(3)) add(
   .a(x),.b(y),.rnd(3'b000),.z(add_result),.status());
 always @(posedge clk) begin
    x<=a; y<=b; s1<=add_result; s2<=s1; z<=s2;
 end
endmodule

module l0_acc #(parameter integer AW=6)(
 input wire clk,rst_n, update, first, drain,
 input wire [AW-1:0] ua, da,
 input wire [255:0] partial,
 output reg [255:0] dout
);
 reg [AW-1:0] addr[0:4];
 reg [4:0] valid;
 reg [255:0] data,previous;
 reg init,from_now,from_prev;
 wire [255:0] sum,q;
 wire old=update&&!first;
 wire [AW-1:0] ra=old?ua:da;
 wire rd=old||drain;
 // Issue t. Result exists after t+4; macro samples the write at t+5.
 // If the next request comes at t+4 it takes sum one edge later.
 // If it comes at t+5 it uses the saved write value. Suppress both reads.
 wire m4=valid[3]&&addr[3]==ra;
 wire m5=valid[4]&&addr[4]==ra;
 wire [255:0] value=from_now?sum:from_prev?previous:q;
 l0_mem #(.AW(AW)) store(.clk(clk),.rd(rd&&!m4&&!m5),.wr(valid[4]),
    .wa(addr[4]),.ra(ra),.d(sum),.q(q));
 always @(posedge clk) begin
    valid<=rst_n?{valid[3:0],update}:0;
    addr[0]<=ua;
    for(integer t=1;t<5;t=t+1) addr[t]<=addr[t-1];
    data<=partial; previous<=sum; init<=first;
    from_now<=m4; from_prev<=m5; dout<=value;
 end
 for(genvar i=0;i<8;i=i+1) begin: lanes
   fp32_pipe lane(.clk(clk),.a(init?32'b0:value[32*i+:32]),
       .b(data[32*i+:32]),.z(sum[32*i+:32]));
 end
`ifndef SYNTHESIS
 always @(posedge clk) if(rst_n) begin
    if(old&&drain) $fatal(1,"L0C shared read %m");
    for(integer t=0;t<3;t=t+1)
       if(rd&&valid[t]&&ra==addr[t]) $fatal(1,"premature feedback %m");
 end
`endif
endmodule
