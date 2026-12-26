`timescale 1ns/1ps
// Store one 8-FP32 word per (row strip,column strip). For J=4 delay
// the even column one cycle. For P=32 Cube align adjacent y and swap
// ownership on odd b. Thus both halves of a 256B result land on distinct
// read ports, including two adjacent rows when N=32.
module l0_result #(parameter integer CUBE=1,R=4,X=8,J=4,OB=256)(
 input wire clk,rst_n,start,input wire [7:0] m,n,k,
 input wire issue,first,last,input wire [1:0] blk,input wire [6:0] u,
 output wire [(CUBE?R:1)*X-1:0] ps_v,input wire [(CUBE?R:1)*X*J*32-1:0] ps_data,
 output wire out_valid,output wire [OB*8-1:0] out_data, output wire done
);
 localparam integer P=X*J, Y=CUBE?R:1, G=CUBE?R:64/P;
 localparam integer W=P/8, DX=8/J, LOGR=$clog2(R);
 localparam integer AW=CUBE?(R*W==16?7:R*W==64?5:6):8;
 localparam integer TBASE=3+(CUBE?8:R-1+8*R);
 localparam integer TI=TBASE+(CUBE?R-1:0)+X-1;
 wire [11:0] tag[0:TI];
 assign tag[0]={issue,first,last,blk,u};
 for(genvar t=0;t<TI;t=t+1) begin: ticks
   l0_delay #(.W(12),.T(1)) step(clk,rst_n,tag[t],tag[t+1]);
 end
 for(genvar y=0;y<Y;y=y+1) begin: result_rows
   for(genvar x=0;x<X;x=x+1) begin: result_columns
     assign ps_v[y*X+x]=tag[TBASE+y+x][11]&&(x*J<n);
   end
 end
 // Single-segment Gemmini can drain concurrently with first writes:
 // at u=1 both rows of a short pair are complete. Otherwise wait until
 // every old-sum read and write has completed. Last pair has same guard.
 wire early=!CUBE && !k[7];
 // When only half the x columns are live, the unused pins have no return.
 wire [11:0] final_tag=(P==64&&n[5])?tag[TI-X/2]:tag[TI];
 wire launch=final_tag[11] && final_tag[9] &&
      (early?(final_tag[6:0]==1):(final_tag[6:0]==m/Y-1));
 wire release_port;
 l0_delay #(.T(4)) guard(clk,rst_n,launch,release_port);
 reg reading;
 reg [7:0] mr;
 reg half,quarter,gap;
 wire get=(reading||release_port)&&!gap;
 wire second=(OB==128)&&quarter;
 wire last_line=(OB==128 ? second : 1'b1)&&(!n[7]||half);
 wire end_get=get&&last_line&&mr+(n[5]?2:1)>=m;
 always @(posedge clk) begin
    if(!rst_n||start) begin
      mr<=0; half<=0; quarter<=0; reading<=0; gap<=0;
    end else begin
      gap<=early&&n[5]&&get&&(OB==256)&&!end_get;
      if(get) begin
        reading<=!end_get;
        if(OB==128) quarter<=!quarter;
        if(last_line) begin mr<=mr+(n[5]?2:1); half<=0; end
        else if(OB==256||second) half<=1;
      end
    end
 end
 wire [G*W*256-1:0] returns;
 for(genvar g=0;g<G;g=g+1) begin: groups
   for(genvar w=0;w<W;w=w+1) begin: words
     localparam integer Y0=CUBE?g:0;
     localparam integer Y1=CUBE&&P==32?(g^1):Y0;
     localparam integer W1=!CUBE&&P==64&&w>=4?w-4:w;
     localparam integer LAT=TBASE+((CUBE&&P==32)?(Y0|1):Y0)+(w+1)*DX-1;
     // A short N on 64-wide Gemmini diverts odd m to the upper four words.
     // Carry each source's tag with its own data to avoid cross-panel mixing.
     localparam integer LAT1=!CUBE&&P==64?TBASE+(W1+1)*DX-1:LAT;
     wire [11:0] ta=tag[LAT], tb=tag[LAT1];
     wire alternate=CUBE?(P==32&&ta[7]):(P==64&&w>=4&&n[5]);
     wire [11:0] tk=alternate?tb:ta;
     wire [6:0] idx=tk[6:0];
     wire [1:0] bb=tk[8:7];
     wire on=CUBE?(w*8<n):(P==32?(g==(n[5]?idx[0]:bb[0])):
                  (!n[5]||idx[0]==(w>=4)));
     wire ena=tk[11]&&on;
     wire [255:0] a_word,b_word;
     for(genvar dx=0;dx<DX;dx=dx+1) begin: slices
        localparam integer SL=32*J;
        localparam integer AT=(Y0*X+w*DX+dx);
        localparam integer BT=(Y1*X+W1*DX+dx);
        l0_delay #(.W(SL),.T(LAT-(TBASE+Y0+w*DX+dx)),.RESET(0)) align0(
           clk,rst_n,ps_data[SL*AT+:SL],a_word[SL*dx+:SL]);
        l0_delay #(.W(SL),.T(LAT1-(TBASE+Y1+W1*DX+dx)),.RESET(0)) align1(
           clk,rst_n,ps_data[SL*BT+:SL],b_word[SL*dx+:SL]);
     end
     wire [255:0] partial=alternate?b_word:a_word;
     wire [AW-1:0] ua=CUBE?(bb*(128/R)+idx):
                     (P==32?(n[5]?idx>>1:{bb[1],idx}):(n[5]?idx>>1:{bb[0],idx}));
     wire [1:0] sel_b=P==32?{half,n[5]?1'b0:(mr[0]^g[0])}:{1'b0,half};
     wire [AW-1:0] da=CUBE?(sel_b*(128/R)+(mr>>LOGR)):
                         (n[5]?(mr>>1):{half,mr[6:0]});
     wire active_group=!CUBE || ((P==32||n[5])?(g/2==mr[LOGR-1:1]):(g==mr[LOGR-1:0]));
     wire drain=get&&active_group&&(!CUBE||!n[5]||w<4);
`ifdef ACC_LEF
     l0_acc acc(
`else
     l0_acc #(.AW(AW)) acc(
`endif
       .clk(clk),.rst_n(rst_n),.update(ena),.first(tk[10]),.drain(drain),
       .ua(ua),.da(da),.partial(partial),.dout(returns[256*(g*W+w)+:256]));
   end
 end
 // Select 32-float halves in original (m,n) order. All banks offer t+2.
 wire [6:0] ret_m;
 wire have,islast,upper;
 l0_delay #(.W(10),.T(2)) ret(clk,rst_n,{get,end_get,second,mr[6:0]},
                                          {have,islast,upper,ret_m});
 wire [6:0] ylo=CUBE?(ret_m%R):0;
 wire [6:0] yhi=CUBE?(n[5]?ylo+1:(P==32?ylo^1:ylo)):(P==32?1:0);
 wire [1023:0] lo=returns[ylo*W*256+:1024];
 wire [1023:0] hi=returns[(yhi*W+((P==64&&(!CUBE||!n[5]))?4:0))*256+:1024];
 wire [OB*8-1:0] joined=OB==256?{hi,lo}:(upper?hi:lo);
 l0_delay #(.T(1),.W(OB*8),.RESET(0)) payload(clk,rst_n,joined,out_data);
 l0_delay #(.T(1),.W(2)) valid(clk,rst_n,{have,islast},{out_valid,done});
endmodule
