`timescale 1ns/1ps
// Gemmini. Build one D x J packet per cycle from B. Stripe by x mod H.
// In a wave, all simultaneously active x are within an interval of H
// columns. Each 1R1W queue thus needs one address, not an X-way crossbar.
module l0_burst #(parameter integer R=8,X=8,D=8,J=8)(
 input wire clk,rst_n,start,b_col,
 input wire [7:0] k,n, input wire [8:0] written,
 output wire fetch,output wire [6:0] row,col,input wire [1023:0] vec,
 input wire [1:0] blk, input wire [3:0] seg,
 output wire primed, input wire fire,input wire [7:0] phase,
 output wire [X-1:0] north_v,output wire [3*X-1:0] north_d,
 output wire [1024*X-1:0] north_b
);
 localparam integer H=R<X?R:X;
 localparam integer QAW=H==8?5:6;
 localparam integer LD=$clog2(D),LJ=$clog2(J);
 wire [5:0] ky=k>>LD, nx=n>>LJ;
 reg [4:0] i,j;
 reg active;
 wire [7:0] slow_end=b_col?(j+1)*J-1:(i+1)*D-1;
 wire [7:0] fast_end=b_col?(i+1)*D-1:(j+1)*J-1;
 wire [7:0] inner=b_col?k:n;
 wire [8:0] last=inner[7]?{slow_end,fast_end[6]}:inner[6]?{1'b0,slow_end}:{2'b0,slow_end[7:1]};
 assign fetch=active&&written>last;
 assign row=i*D;
 assign col=j*J;
 always @(posedge clk) begin
   if(!rst_n||start) begin
     active<=rst_n&&start; i<=0; j<=0;
   end else if(fetch) begin
     if(b_col) begin
       if(i==ky-1) begin i<=0; j<=j+1'b1; end
       else i<=i+1'b1;
     end else begin
       if(j==nx-1) begin j<=0; i<=i+1'b1; end
       else j<=j+1'b1;
     end
     if(i==ky-1 && j==nx-1) active<=0;
   end
 end
 function automatic [5:0] address(input [4:0] kidx,nidx);
   address=(nidx/H)*(128/D)+kidx;
 endfunction
 wire push;
 wire [5:0] wa;
 wire [2:0] dest;
 wire [2:0] stripe=j%H;
 l0_delay #(.W(10),.T(3)) pw(clk,rst_n,{fetch,address(i,j),stripe},{push,wa,dest});
 reg [8:0] count;
 always @(posedge clk)
   if(!rst_n||start) count<=0;
   else if(push) count<=count+1'b1;
 // Offset of the last nonpadding packet belonging to this panel.
 wire [5:0] klast=(seg+1)*R>=ky?ky-1:(seg+1)*R-1;
 wire [5:0] nlast=(blk+1)*X>=nx?nx-1:(blk+1)*X-1;
 wire [8:0] end_index=b_col?nlast*ky+klast:klast*nx+nlast;
 // Each D-row (or J-column) band adds exactly one cycle of
 // service per new packet. The builder cannot bubble once launched.
 // The final packet of the panel has the tightest read deadline.
 wire [4:0] slack=(n<X*J?n/J:X)-1+R-1-(klast%R);
 assign primed=(count!=0) && (count+slack>end_index);
 wire [X-1:0] take,pad;
 wire [5:0] ra[0:X-1];
 wire [1023:0] packet[0:H-1];
 for(genvar x=0;x<X;x=x+1) begin: columns
    wire [2:0] d=R-1+x-phase;
    wire [4:0] kk=seg*R+d, nn=blk*X+x;
    assign take[x]=fire && phase>=x && phase<x+R && nn<nx;
    assign pad[x]=kk>=ky;
    assign ra[x]=address(kk,nn);
    wire zero;
    l0_delay #(.W(5),.T(3)) north(clk,rst_n,{take[x],d,pad[x]},
       {north_v[x],north_d[3*x+:3],zero});
    assign north_b[1024*x+:1024]=zero?'0:packet[x%H];
 end
 for(genvar h=0;h<H;h=h+1) begin: queues
    reg rd;
    reg [5:0] ri;
    integer x;
    always @* begin
       rd=0; ri=0;
       for(x=h;x<X;x=x+H) if(take[x]&&!pad[x]) begin
         rd=1; ri=ra[x];
       end
    end
`ifndef SYNTHESIS
    always @(posedge clk) if(rst_n && QAW==5 && ((rd&&ri[5])||(push&&dest==h&&wa[5])))
        $fatal(1,"B address outside reduced depth");
`endif
    wire [1023:0] q;
    for(genvar z=0;z<4;z=z+1) begin: word
       l0_mem #(.AW(QAW)) rf(.clk(clk),.wr(push&&dest==h),.rd(rd),
          .wa(wa[QAW-1:0]),.ra(ri[QAW-1:0]),.d(vec[256*z+:256]),.q(q[256*z+:256]));
    end
    l0_delay #(.W(1024),.T(2),.RESET(0)) align(clk,rst_n,q,packet[h]);
 end
endmodule
