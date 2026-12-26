`timescale 1ns/1ps
// Optional one-command lookahead. Hold shape and layout throughout a chain.
// At slot_free assert preload to start the next A/B trains on the following
// cycle. The previous command continues draining C. start still follows done.
module l0_top #(parameter integer CUBE=1,R=4,X=8,D=16,J=4,OB=256)(
 input wire clk,rst_n,start,preload, output wire slot_free,input wire [7:0] m,n,k,
 input wire a_col,b_col,a_valid,b_valid,input wire [1023:0] a_data,b_data,
 output wire [R-1:0] west_v,output wire [1023:0] west_a,
 output wire [X-1:0] north_v,output wire [(CUBE?1:X)*1024-1:0] north_b,
 output wire [3*X-1:0] north_d,
 output wire [(CUBE?R:1)*X-1:0] ps_v,
 input wire [(CUBE?R:1)*X*J*32-1:0] ps_data,
 output wire out_valid,output wire [8*OB-1:0] out_data,output wire done
);
 localparam integer P=X*J,S=CUBE?D:64, H=CUBE?R:1;
 wire [7:0] U=m/H;
 wire [7:0] cols=n<P?n/J:X;
 wire [7:0] span=CUBE&&cols>U?cols:U;
 wire [7:0] ain=a_col?m:k, bin=b_col?k:n;
 wire [8:0] wa,wb;
 reg [7:0] phase;
 reg [1:0] blk;
 reg [3:0] seg;
 reg active;
 wire last_b=(blk+1)*P>=n;
 wire last_q=(seg+1)*S>=k;
 wire [6:0] abase=seg*S;
 wire [6:0] bbase=blk*P;
 // Zero-based beat containing the latest element of a rectangle.
 function automatic [8:0] prefix(input [7:0] inner, input cm, input [7:0] r,c);
    reg [7:0] slow,fast;
    begin
       slow=cm?c:r; fast=cm?r:c;
       prefix=inner[7]?{slow,fast[6]}:inner[6]?{1'b0,slow}:{2'b0,slow[7:1]};
    end
 endfunction
 wire [7:0] kend=last_q?k-1:abase+S-1;
 wire [7:0] nend=last_b?n-1:bbase+P-1;
 // max(prefix(v)-v) occurs at one of the two endpoints for these
 // aligned powers of two. Future beats are guaranteed after first push.
 wire [8:0] a0=prefix(ain,a_col,H-1,kend), a1=prefix(ain,a_col,m-1,kend);
 wire [8:0] b0=prefix(bin,b_col,kend,bbase+J-1), b1=prefix(bin,b_col,kend,nend);
 // Gemmini spends R-1 clocks on B before the first A read.
 wire [8:0] ahead=wa+(CUBE?0:R-1);
 wire a_ok=(wa!=0) && ahead>a0 && (ahead+U>a1+1'b1);
 wire b_ok;
 wire fire=active && (phase!=0 || (a_ok&&b_ok));
 // All pipeline reads are sampled before their page is released. Only
 // A still has the R-1 cycle lead at the Gemmini scheduler boundary.
 wire finish=fire && phase==span-1 && last_q && last_b;
 l0_delay #(.T(CUBE?1:R)) release_ab(clk,rst_n,finish,slot_free);
 reg prepared;
 wire reload=preload || (start && !prepared);
 always @(posedge clk) begin
   if(!rst_n || start) prepared<=0;
   else if(preload) prepared<=1;
 end
`ifndef SYNTHESIS
 always @(posedge clk) if(rst_n && preload && !slot_free)
   $fatal(1,"preload outside the release slot");
`endif
 always @(posedge clk) begin
   if(!rst_n || start) begin
     active<=rst_n&&start; phase<=0; blk<=0; seg<=0;
   end else if(fire) begin
     if(phase==span-1) begin
       phase<=0;
       if(last_q&&last_b) active<=0;
       // Follow the contiguous groups in B. No change to any input stream.
       if(b_col) begin
         if(last_q) begin seg<=0; blk<=blk+1'b1; end
         else seg<=seg+1'b1;
       end else begin
         if(last_b) begin blk<=0; seg<=seg+1'b1; end
         else blk<=blk+1'b1;
       end
     end else phase<=phase+1'b1;
   end
 end
 wire issue=fire&&phase<U;
 wire af;
 wire [6:0] ar,ac;
 wire [6:0] ai=phase*H;
 l0_delay #(.T(CUBE?0:R-1),.W(15)) a_issue(clk,rst_n,{issue,ai,abase},{af,ar,ac});
 wire [1023:0] av,bv;
 l0_input #(.H(H)) A(.clk(clk),.rst_n(rst_n),.clear(reload),
    .col_major(a_col),.inner(ain),.push(a_valid),.payload(a_data),.installed(wa),
    .fetch(af),.row(ar),.col(ac),.vec(av));
 for(genvar y=0;y<R;y=y+1) begin: west
    localparam integer T=CUBE?y:8*y;
    wire [16*D-1:0] row=(!CUBE&&y*D>=k)?'0:av[16*D*y+:16*D];
    l0_delay #(.T(3+T)) v(clk,rst_n,af,west_v[y]);
    l0_delay #(.T(T),.W(16*D),.RESET(0)) data(clk,rst_n,row,west_a[16*D*y+:16*D]);
 end
 wire bf;
 wire [6:0] br,bc;
 l0_input #(.H(D)) B(.clk(clk),.rst_n(rst_n),.clear(reload),
    .col_major(b_col),.inner(bin),.push(b_valid),.payload(b_data),.installed(wb),
    .fetch(bf),.row(br),.col(bc),.vec(bv));
 if(CUBE) begin: cube_path
   assign b_ok=wb>b0 && (wb+cols>b1+1'b1);
   assign bf=fire&&phase<cols;
   assign br=abase;
   assign bc=bbase+phase*J;
   wire [X-1:0] which=bf?(1'b1<<phase):0;
   l0_delay #(.W(X),.T(3)) v(clk,rst_n,which,north_v);
   assign north_d='0;
   assign north_b=bv;
 end else begin: gem_path
   l0_burst #(.R(R),.X(X),.D(D),.J(J)) burst(
    .clk(clk),.rst_n(rst_n),.start(reload),.b_col(b_col),.k(k),.n(n),.written(wb),
    .fetch(bf),.row(br),.col(bc),.vec(bv),.blk(blk),.seg(seg),.primed(b_ok),
    .fire(fire),.phase(phase),.north_v(north_v),.north_d(north_d),.north_b(north_b));
 end
 l0_result #(.CUBE(CUBE),.R(R),.X(X),.J(J),.OB(OB)) C(
    .clk(clk),.rst_n(rst_n),.start(start),.m(m),.n(n),.k(k),
    .issue(issue),.first(seg==0),.last(last_q&&last_b),.blk(blk),.u(phase[6:0]),
    .ps_v(ps_v),.ps_data(ps_data),.out_valid(out_valid),.out_data(out_data),.done(done));
endmodule
