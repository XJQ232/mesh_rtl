`timescale 1ns/1ps
// Delay 0 is a wire. Only control pipelines require reset.
module l0_delay #(parameter integer W=1, T=1, RESET=1)(
 input wire clk,rst_n,input wire [W-1:0] din,output wire [W-1:0] dout
);
 wire [W-1:0] s[0:T];
 assign s[0]=din;
 for(genvar j=0;j<T;j=j+1) begin: stage
   reg [W-1:0] q;
   always @(posedge clk) q<=RESET&&!rst_n?'0:s[j];
   assign s[j+1]=q;
 end
 assign dout=s[T];
endmodule
