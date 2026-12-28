`timescale 1ns/1ps
// Drop-in replacement of rtl/l0_input.sv for the separate wide build.
// A mask bit enables 64 contiguous data bits. Same-address R/W is forbidden.
module l0_input_rf #(parameter integer AW=7)(
 input wire clk,rd,
 input wire [3:0] enable,
 input wire [AW-1:0] wa,ra,
 input wire [255:0] d,
 output wire [255:0] q
);
 wire wr=|enable;
`ifdef L0_FAST
 reg [255:0] rf [0:(1<<AW)-1];
 reg [255:0] sampled;
 always @(posedge clk) begin
   for (int z=0;z<4;z++) if (enable[z]) rf[wa][64*z+:64]<=d[64*z+:64];
   if(rd) sampled<=rf[ra];
 end
 assign q=sampled;
`else
 wire we,re;
 wire [3:0] sel;
 wire [AW-1:0] a,b;
 wire [255:0] din,bweb;
`ifdef L0_VCS
 // Functional-model hold margin, same as rtl/l0_mem.sv.
 assign #0.35 {we,re,sel,a,b,din}={wr,rd,enable,wa,ra,d};
`else
 assign {we,re,sel,a,b,din}={wr,rd,enable,wa,ra,d};
`endif
 for(genvar z=0;z<4;z++) assign bweb[z*64+:64]={64{!sel[z]}};
`define WIDE_RF_PINS .CLKW(clk),.CLKR(clk),.WEB(!we),.REB(!re),.AA(a),.AB(b),.BWEB(bweb),.D(din),.Q(q), \
    .SD(1'b0),.DSLP(1'b0),.DSLPLV(1'b0),.PUDELAY_SD(),.PUDELAY_DSLP(), \
    .BIST(1'b0),.WEBM(1'b1),.REBM(1'b1),.AMA({AW{1'b0}}),.AMB({AW{1'b0}}), \
    .BWEBM({256{1'b0}}),.DM({256{1'b0}}),.FADIO('0),.REDENIO(1'b0),.SE(1'b0),.DFTBYP(1'b0), \
    .SIC(1'b0),.SID(2'b0),.SOC(),.SOD(),.RCT(2'b01),.WCT(2'b01),.KP(2'b10)
 if(AW==6) begin: small_rf
   TS6N7SVTA64X256M1FWBZHOCP mem(`WIDE_RF_PINS);
 end else begin: medium_rf
   TS6N7SVTA128X256M1FWBZHOCP mem(`WIDE_RF_PINS);
 end
`undef WIDE_RF_PINS
`endif
`ifndef SYNTHESIS
 always @(posedge clk) if(wr && rd && wa==ra) $fatal(1,"wide input RF collision %m %h",wa);
`endif
endmodule

module l0_input #(parameter integer H=4)(
 input wire clk,rst_n,clear,
 input wire col_major, input wire [7:0] inner,
 input wire push, input wire [1023:0] payload,
 output reg [8:0] installed,
 input wire fetch, input wire [6:0] row,col,
 output reg [1023:0] vec
);
 localparam integer W=64/H;
 function automatic [2:0] rev3(input [2:0] v);
   rev3={v[0],v[1],v[2]};
 endfunction
 function automatic [3:0] rev4(input [3:0] v);
   rev4={v[0],v[1],v[2],v[3]};
 endfunction

 // One accepted beat at t, physical write at t+2, first possible read t+3.
 reg [7:0] counter;
 wire [6:0] slow=inner[7]?counter[7:1]:inner[6]?counter[6:0]:{counter[5:0],1'b0};
 wire fast6=inner[7] && counter[0];
 wire [6:0] rs=col_major?col:row;
 wire [6:0] rf=col_major?row:col;
 reg [6:0] s1,s2;
 reg fast1,fast2,wr1,wr2,short1,short2,cm1,cm2;
 always @(posedge clk) begin
   if(!rst_n || clear) begin
     counter<=0; installed<=0; wr1<=0; wr2<=0;
   end else begin
     if(push) counter<=counter+1'b1;
     wr1<=push; wr2<=wr1;
     if(wr2) installed<=installed+1'b1;
   end
   s1<=slow; s2<=s1; fast1<=fast6; fast2<=fast1;
   short1<=inner[5]; short2<=short1;
   cm1<=col_major; cm2<=cm1;
 end

 if (H==4 || H==16) begin: pair
   // Word = 2 slow x 8 fast. Bank = rev3(slow>>1) XOR (fast>>3).
   // The high fast bit belongs to the address. A 32-wide stream joins
   // both slow rows in a single write to four of the eight banks.
   wire [2:0] wk=rev3(slow[3:1]);
   wire [2:0] rk=rev3(rs[3:1]) ^ rf[5:3];
   wire span4=(H==4)?col_major:!col_major;
   reg [2:0] wk1,wk2,rk1,rk2;
   reg half1,half2;
   reg [1023:0] wlo,wd;
   wire [2047:0] q;
   reg [2047:0] rlo;
   always @(posedge clk) begin
     wk1<=wk; wk2<=wk1; rk1<=rk; rk2<=rk1;
     half1<=rf[2]; half2<=half1;
   end
   for(genvar b=0;b<8;b++) begin: banks
     localparam [2:0] ID=b;
     wire [2:0] w0=ID^{1'b0,wk[1:0]};
     wire [2:0] w1=ID^{wk1[2],2'b0};
     wire [2:0] r0=ID^{rk1[2:1],1'b0};
     always @(posedge clk) begin
       wlo[128*b+:128]<=payload[128*w0+:128];
       wd[128*b+:128]<=wlo[128*w1+:128];
       rlo[256*b+:256]<=q[256*r0+:256];
     end
     wire [127:0] lo=wd[128*b+:128], hi=wd[128*(b^4)+:128];
     wire [255:0] dat={short2?hi:lo,lo};
     wire [3:0] en=!wr2?0:short2?((ID[2]==wk2[2])?4'hf:0):
                       (s2[0]?4'b1100:4'b0011);
     wire [2:0] delta=ID^rk;
     wire [2:0] dy=rev3(delta)&(span4?3'b111:3'b001);
     wire [6:0] ra={rs[6:4],rs[3:1]|dy,rf[6]};
     wire valid=span4 || !delta[1];
     l0_input_rf mem(.clk(clk),.rd(fetch && valid),.enable(en),
       .wa({s2[6:1],fast2}),.ra(ra),.d(dat),.q(q[256*b+:256]));
   end
   for(genvar t=0;t<64;t++) begin: lanes
     localparam integer Y=t/W, X=t%W;
     localparam [2:0] BY=rev3(Y/2)^(X/8), BX=rev3(X/2)^(Y/8);
     localparam [3:0] L0=(Y%2)*8+(X%8), L1=(X%2)*8+(Y%8);
     wire [2:0] b0=BY^{2'b0,rk2[0]}, b1=BX^{2'b0,rk2[0]};
     wire [3:0] a0=L0|{1'b0,(W==4)&&half2,2'b0};
     wire [3:0] a1=L1|{1'b0,(H==4)&&half2,2'b0};
     always @(posedge clk) vec[16*t+:16]<=cm2?rlo[16*{b1,a1}+:16]:rlo[16*{b0,a0}+:16];
   end
 end else if(H==8) begin: square
   // 1 slow x 16 fast. Four whole writes, eight half-word selections.
   wire [2:0] wk=rev3(slow[2:0]) ^ {fast6,2'b0};
   wire [2:0] rk=rev3(rs[2:0]) ^ rf[6:4];
   wire [1:0] rotate=inner[5]?{wk[2],wk[0]}:wk[1:0];
   reg [2:0] wk1,wk2,rk1,rk2;
   reg half1;
   reg [1023:0] wlo,wd,rlo;
   wire [1023:0] halves;
   always @(posedge clk) begin
     wk1<=wk; wk2<=wk1; rk1<=rk; rk2<=rk1; half1<=rf[3];
   end
   for(genvar j=0;j<4;j++) begin: chunks
     localparam [1:0] ID=j;
     wire [1:0] source=ID^rotate;
     always @(posedge clk) begin
       wlo[256*j+:256]<=payload[256*source+:256];
       wd[256*j+:256]<=wlo[256*j+:256];
     end
   end
   for(genvar b=0;b<8;b++) begin: banks
     localparam [2:0] ID=b;
     wire [2:0] offset=ID^wk2;
     wire wr=wr2 && !(short2?offset[1]:offset[2]);
     wire [1:0] word=short2?{ID[2],ID[0]}:ID[1:0];
     wire [6:0] wa=s2|{6'b0,short2&&offset[2]};
     wire [6:0] ra=rs|{4'b0,rev3(ID^rk)};
     wire [255:0] q;
     l0_input_rf mem(.clk(clk),.rd(fetch),.enable({4{wr}}),
         .wa(wa),.ra(ra),.d(wd[256*word+:256]),.q(q));
     assign halves[128*b+:128]=half1?q[255:128]:q[127:0];
     wire [2:0] sel=ID^{1'b0,rk1[1:0]};
     always @(posedge clk) rlo[128*b+:128]<=halves[128*sel+:128];
   end
   for(genvar t=0;t<64;t++) begin: lanes
     localparam [2:0] Y=t/8,X=t%8;
     wire [2:0] b0=rev3(Y)^{rk2[2],2'b0},b1=rev3(X)^{rk2[2],2'b0};
     always @(posedge clk) vec[16*t+:16]<=cm2?rlo[16*{b1,Y}+:16]:rlo[16*{b0,X}+:16];
   end
 end else if(H==1) begin: row64
   // Gemmini A. Column streams use 4x4 words, row streams use 1x16
   // words. No row may depend on a later row-major beat for its data.
   wire [3:0] row_key=rev4(slow[3:0])^{1'b0,fast6,2'b0};
   wire [1:0] row_rot=inner[5]?{row_key[3],row_key[0]}:row_key[1:0];
   wire [3:0] wk=col_major?rev4(slow[5:2]):{row_rot,2'b0};
   wire [3:0] rk=col_major?row[5:2]:rev4(row[3:0])^{1'b0,col[6],2'b0};
   reg [3:0] wk1,wk2,rk1,rk2;
   reg [1:0] lane1;
   reg [1023:0] wlo,wd,read_row,read_col;
   wire [4095:0] q;
   wire [1023:0] picked;
   always @(posedge clk) begin
     wk1<=wk; wk2<=wk1; rk1<=rk; rk2<=rk1; lane1<=row[1:0];
   end
   for(genvar b=0;b<16;b++) begin: banks
     localparam [3:0] ID=b;
     wire [3:0] w0=ID^{2'b0,wk[1:0]}, w1=ID^{wk1[3:2],2'b0};
     always @(posedge clk) begin
       wlo[64*b+:64]<=payload[64*w0+:64];
       wd[64*b+:64]<=wlo[64*w1+:64];
     end
     // Row stream writes one 256-bit word in each of four active banks.
     wire [3:0] row_delta=ID^rev4(s2[3:0])^{1'b0,fast2,2'b0};
     wire row_en=short2?!(|row_delta[2:1]):!(|row_delta[3:2]);
     wire [1:0] word=short2?{ID[3],ID[0]}:ID[1:0];
     wire [5:0] row_wa={fast2,short2?1'b0:row_delta[1],row_delta[0],s2[6:4]};
     wire [255:0] row_data=wd[256*word+:256];
     // A 32-high column input carries two adjacent columns. They update
     // two quarters of the same word, even in the final pair.
     wire [63:0] first=wd[64*b+:64], second=wd[64*(b^8)+:64];
     wire [255:0] col_data=short2?{2{second,first}}:{4{first}};
     wire [3:0] col_en=short2?((ID[3]!=wk2[3])?0:(s2[1]?4'b1100:4'b0011)):
                              (4'b0001<<s2[1:0]);
     wire [3:0] en=wr2?(cm2?col_en:{4{row_en}}):0;
     wire [3:0] rd_delta=ID^rk;
     wire [5:0] row_ra={col[6],rd_delta[1:0],row[6:4]};
     wire [5:0] col_ra={col[6],rev4(rd_delta),row[6]};
     wire rd=fetch&&(col_major || (!(|rd_delta[3:2]) && (!inner[5] || !rd_delta[1])));
     l0_input_rf #(.AW(6)) mem(.clk(clk),.rd(rd),.enable(en),
         .wa(cm2?{s2[6:2],fast2}:row_wa),.ra(col_major?col_ra:row_ra),
         .d(cm2?col_data:row_data),.q(q[256*b+:256]));
     for(genvar j=0;j<4;j++) begin: slice
       assign picked[64*b+16*j+:16]=q[256*b+64*j+16*lane1+:16];
     end
     wire [3:0] sel=ID^{rk1[3:2],2'b0};
     always @(posedge clk) read_col[64*b+:64]<=picked[64*sel+:64];
   end
   for(genvar g=0;g<4;g++) begin: rows
     localparam [1:0] ID=g;
     wire [3:0] source={rk1[3:2],ID};
     wire [1:0] dest=ID^rk2[1:0];
     always @(posedge clk) read_row[256*g+:256]<=q[256*source+:256];
     for(genvar z=0;z<4;z++) begin: chunk
       localparam [3:0] POS=rev4(4*g+z);
       wire [3:0] src=POS^{2'b0,rk2[1:0]};
       always @(posedge clk) vec[256*g+64*z+:64]<=cm2?read_col[64*src+:64]:read_row[256*dest+64*z+:64];
     end
   end
 end
`ifndef SYNTHESIS
 initial if (H!=1 && H!=4 && H!=8 && H!=16) $fatal(1,"unsupported H=%0d",H);
`endif
endmodule
