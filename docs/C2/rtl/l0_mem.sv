`timescale 1ns/1ps
// TT 1R1W RF, one physical instance. AA writes, AB reads; same-address
// simultaneous read/write is excluded by the controller. No data bypass.
module l0_mem #(parameter integer W=256, AW=8)(
 input wire clk, wr, rd,
 input wire [AW-1:0] wa, ra,
 input wire [W-1:0] d,
 output wire [W-1:0] q
);
`ifdef L0_FAST
 reg [W-1:0] mem[0:(1<<AW)-1];
 reg [W-1:0] sampled;
 always @(posedge clk) begin
   if(wr) mem[wa]<=d;
   if(rd) sampled<=mem[ra];
 end
 assign q=sampled;
`else
 wire we,re;
 wire [AW-1:0] a,b;
 wire [W-1:0] din;
`ifdef L0_VCS
 assign #0.35 {we,re,a,b,din}={wr,rd,wa,ra,d}; // functional model hold only
`else
 assign {we,re,a,b,din}={wr,rd,wa,ra,d};
`endif
`define L0_PINS .CLKW(clk),.CLKR(clk),.WEB(!we),.REB(!re),.AA(a),.AB(b),.BWEB({W{1'b0}}),.D(din),.Q(q), \
    .SD(1'b0),.DSLP(1'b0),.DSLPLV(1'b0),.PUDELAY_SD(),.PUDELAY_DSLP(), \
    .BIST(1'b0),.WEBM(1'b1),.REBM(1'b1),.AMA({AW{1'b0}}),.AMB({AW{1'b0}}), \
    .BWEBM({W{1'b0}}),.DM({W{1'b0}}),.FADIO('0),.REDENIO(1'b0),.SE(1'b0),.DFTBYP(1'b0), \
    .SIC(1'b0),.SID(2'b0),.SOC(),.SOD(),.RCT(2'b01),.WCT(2'b01),.KP(2'b10)
 if(W==16) begin: narrow
   TS6N7SVTA256X16M4FWBZHOCP mem(`L0_PINS);
 end else if(AW==5) begin: shallow_rf
   TS6N7SVTA32X256M1FWBZHOCP mem(`L0_PINS);
 end else if(AW==6) begin: small_rf
   TS6N7SVTA64X256M1FWBZHOCP mem(`L0_PINS);
 end else if(AW==7) begin: medium_rf
   TS6N7SVTA128X256M1FWBZHOCP mem(`L0_PINS);
 end else begin: deep_rf
   TS6N7SVTA256X256M1FWBZHOCP mem(`L0_PINS);
 end
`undef L0_PINS
`endif
`ifndef SYNTHESIS
 always @(posedge clk) if(wr && rd && wa==ra) $fatal(1,"L0 RF simultaneous access %m %h",wa);
`endif
endmodule
