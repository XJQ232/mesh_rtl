`timescale 1ps/1ps
// Test-only array. Each step below consumes only the *actual* A/B pins.
// One-hop links, two generation-tagged pages, same-edge write/use bypass
// and an eight-cycle ring per tile. There is no golden C input to this module.
module mesh_ref #(
    parameter integer CUBE=1, R=4, X=8, D=16, J=4, L=8
) (
    input wire clk, rst_n, start,
    input wire [7:0] m, n, k,
    input wire [R-1:0] west_v, input wire [1023:0] west_a,
    input wire [X-1:0] north_v, input wire [(CUBE?1:X)*1024-1:0] north_b,
    input wire [X*3-1:0] north_d,
    output reg [(CUBE?R:1)*X-1:0] expected_ps_v,
    output reg [(CUBE?R:1)*X*J*32-1:0] ps_data
);
    localparam integer T=R*X;
    // Inputs are checked bitwise at the boundary. Recover exact signed
    // numerators in units of 1/8. Products and local sums have units of 1/64.
    function automatic int numerator(input logic [15:0] value);
        int mag;
        mag=(128+value[6:0]) >> (131-value[14:7]);
        return value[15] ? -mag : mag;
    endfunction

    function automatic [31:0] as_fp32(input int value);
        shortreal scaled;
        scaled=$itor(value)/64.0;
        return $shortrealtobits(scaled);
    endfunction

    bit av[0:T-1], bv[0:T-1], valid[0:T-1][0:L-1];
    int dest[0:T-1], sent[0:T-1], loaded[0:T-1];
    int generation[0:T-1][0:1], tag[0:T-1][0:L-1];
    int a[0:T-1][0:D-1], b[0:T-1][0:D*J-1];
    int weight[0:T-1][0:1][0:D*J-1], result[0:T-1][0:L-1][0:J-1];
    int slot;

    // Traverse bottom to top and right to left. Sources and the upper
    // tile's old pipeline slot have not been modified yet at this edge.
    always @(posedge clk) begin : propagate
        int z, count, e, p, sum, lanes;
        if (!rst_n || start) begin
            slot=0;
            for (z=0;z<T;z++) begin
                av[z]=0; bv[z]=0; sent[z]=0; loaded[z]=0;
                generation[z][0]=-1; generation[z][1]=-1;
                for (int l=0;l<L;l++) valid[z][l]=0;
            end
        end else begin
            count=CUBE ? m/R : m;
            for (int y=R-1;y>=0;y--) begin
                for (int x=X-1;x>=0;x--) begin
                    z=y*X+x;
                    if (x==0) begin
                        av[z]=west_v[y];
                        if (av[z]) for (int i=0;i<D;i++)
                            a[z][i]=numerator(west_a[16*(y*D+i)+:16]);
                    end else begin
                        av[z]=av[z-1];
                        if (av[z]) for (int i=0;i<D;i++) a[z][i]=a[z-1][i];
                    end
                    if (y==0) begin
                        bv[z]=north_v[x];
                        if (bv[z]) begin
                            dest[z]=north_d[3*x+:3];
                            for (int i=0;i<D*J;i++)
                                b[z][i]=numerator(north_b[16*((CUBE?0:x)*D*J+i)+:16]);
                        end
                    end else begin
                        bv[z]=bv[z-X];
                        if (bv[z]) begin
                            dest[z]=dest[z-X];
                            for (int i=0;i<D*J;i++) b[z][i]=b[z-X][i];
                        end
                    end
                    if (bv[z] && (CUBE || dest[z]==y)) begin
                        p=loaded[z]&1;
                        generation[z][p]=loaded[z]++;
                        for (int i=0;i<D*J;i++) weight[z][p][i]=b[z][i];
                        if (!CUBE) bv[z]=0;
                    end
                    lanes=(x*J<n);
                    valid[z][slot]=av[z] && lanes;
                    if (!CUBE && y>0 && valid[z][slot]!=valid[z-X][slot])
                        $fatal(1,"A/Pin validity mismatch y=%0d x=%0d",y,x);
                    if (valid[z][slot]) begin
                        tag[z][slot]=sent[z]++;
                        e=tag[z][slot]/count;
                        p=e&1;
                        if (generation[z][p]!=e)
                            $fatal(1,"wrong B generation y=%0d x=%0d want=%0d got=%0d",y,x,e,generation[z][p]);
                        if (!CUBE && y>0 && tag[z-X][slot]!=tag[z][slot])
                            $fatal(1,"Pin tag mismatch y=%0d x=%0d",y,x);
                        for (int j=0;j<J;j++) begin
                            sum=0;
                            if (!CUBE && y>0) sum=result[z-X][slot][j];
                            for (int i=0;i<D;i++) sum+=a[z][i]*weight[z][p][i*J+j];
                            result[z][slot][j]=sum;
                        end
                    end
                end
            end
            slot=(slot+1)%L;
        end
    end

    // Sampled by DUT at the following rising edge, exactly L edges after issue.
    always @(negedge clk) begin : publish
        int z;
        ps_data='0;
        for (int port=0;port<(CUBE?R:1)*X;port++) begin
            z=CUBE ? port : (R-1)*X+port;
            expected_ps_v[port]=valid[z][slot];
            if (valid[z][slot]) for (int j=0;j<J;j++)
                ps_data[32*(port*J+j)+:32]=as_fp32(result[z][slot][j]);
        end
    end
endmodule
