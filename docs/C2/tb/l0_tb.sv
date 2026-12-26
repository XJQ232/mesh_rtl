`timescale 1ps/1ps
// Monitor time at rising edges. t=0 is the first input beat. This scoreboard
// observes F via x=0 and independently predicts every other boundary event.
module l0_tb;
    localparam integer CUBE=`TB_CUBE, R=`TB_R, X=`TB_X, D=`TB_D, J=`TB_J, OB=`TB_OB;
    localparam integer L=8, P=X*J, S=CUBE?D:R*D, PORTS=(CUBE?R:1)*X;
    bit clk, rst_n, start, a_valid, b_valid;
    int M,N,K,ac,bc,da,db;
    wire [7:0] m=M, n=N, k=K;
    wire a_col=ac[0], b_col=bc[0];
    reg [1023:0] a_data, b_data;
    wire [R-1:0] west_v;
    wire [1023:0] west_a;
    wire [X-1:0] north_v;
    wire [(CUBE?1:X)*1024-1:0] north_b;
    wire [3*X-1:0] north_d;
    wire [PORTS-1:0] ps_v, expected_ps_v;
    wire [PORTS*J*32-1:0] ps_data;
    wire out_valid, done;
    wire [8*OB-1:0] out_data;
    always #500 clk=~clk;
    initial begin : verify_clock
        time previous_edge;
        @(posedge clk);
        previous_edge=$time;
        @(posedge clk);
        if ($time-previous_edge!=1000) $fatal(1,"clock period");
        $display("CLOCK period=%0d ps L=%0d",$time-previous_edge,L);
    end
    int panel_log;
    initial begin
        panel_log=$fopen("panels.csv","w");
        if (!panel_log) $fatal(1,"panel log");
        $fdisplay(panel_log,"id,panel,b,q,F");
    end

    wire slot_free;
    int chain_index;
    wire preload=slot_free && chain_index<2;
    l0_top #(.CUBE(CUBE),.R(R),.X(X),.D(D),.J(J),.OB(OB)) dut(.*);
    mesh_ref #(.CUBE(CUBE),.R(R),.X(X),.D(D),.J(J),.L(L)) mesh(.*);

    int fd, logfd, trials, id, t, u, nb, qn, panels, active_x, launched;
    int first_b, first_a, first_sum, last_sum, first_out, last_out;
    int f[0:63], seen_a[0:R-1], seen_b[0:X-1], seen_ps[0:PORTS-1];
    int a_beats, b_beats, outputs, ps_words;
    reg [1023:0] a_img[0:255], b_img[0:255], gold[0:511];
    int aa[0:16383], bb[0:16383];

    function automatic int a_at(input int row, inner);
        return ac ? inner*M+row : row*K+inner;
    endfunction
    function automatic int b_at(input int inner, col);
        return bc ? col*K+inner : inner*N+col;
    endfunction
    function automatic int panel_q(input int e);
        return bc ? e%qn : e/nb;
    endfunction
    function automatic int panel_b(input int e);
        return bc ? e/qn : e%nb;
    endfunction

    task automatic read_case;
        int z;
        if ($fscanf(fd,"%d %d %d %d %d %d %d",M,N,K,ac,bc,da,db)!=7)
            $fatal(1,"header id=%0d",id);
        if (!(M inside {32,64,128}) || !(N inside {32,64,128}) || !(K inside {32,64,128}) ||
            da<0 || db<0 || (da && db)) $fatal(1,"shape or offset");
        u=CUBE ? M/R : M;
        nb=(N+P-1)/P;
        qn=(K+S-1)/S;
        panels=nb*qn;
        active_x=N<P ? N/J : X;
        a_beats=M*K/64;
        b_beats=K*N/64;
        for (int i=0;i<a_beats;i++)
            if ($fscanf(fd,"%h",a_img[i])!=1 || $isunknown(a_img[i])) $fatal(1,"A vector");
        for (int i=0;i<b_beats;i++)
            if ($fscanf(fd,"%h",b_img[i])!=1 || $isunknown(b_img[i])) $fatal(1,"B vector");
        for (int i=0;i<M*N/32;i++)
            if ($fscanf(fd,"%h",gold[i])!=1 || $isunknown(gold[i])) $fatal(1,"C vector");

        // Denominators are powers of two. Reconstruct numerical values once
        // using the language's float decoder, independent of mesh_ref.
        for (int i=0;i<M*K;i++) begin
            z=a_at(i/K,i%K);
            aa[i]=$rtoi(8.0*$bitstoshortreal({a_img[z/64][16*(z%64)+:16],16'b0}));
        end
        for (int i=0;i<N*K;i++) begin
            z=b_at(i%K,i/K);
            bb[i]=$rtoi(8.0*$bitstoshortreal({b_img[z/64][16*(z%64)+:16],16'b0}));
        end
        for (int y=0;y<R;y++) seen_a[y]=0;
        for (int x=0;x<X;x++) seen_b[x]=0;
        for (int p=0;p<PORTS;p++) seen_ps[p]=0;
        first_b=-1; first_a=-1; first_sum=-1; last_sum=-1; first_out=-1; last_out=-1;
        launched=0; outputs=0; ps_words=0;
    endtask

    task automatic check_north;
        int count, e, d, inner, col, z;
        bit need;
        reg [15:0] want, got;
        count=CUBE ? 1 : R;
        if (CUBE && !$onehot0(north_v)) $fatal(1,"multiple Cube north packets");
        if (north_v[0] && seen_b[0]%count==0) begin
            e=launched;
            if (e>=panels) $fatal(1,"extra panel id=%0d t=%0d",id,t);
            f[e]=t+count-1;
            $fdisplay(panel_log,"%0d,%0d,%0d,%0d,%0d",id,e,panel_b(e),panel_q(e),f[e]);
            if (e>0 && (f[e]-f[e-1]<u || f[e]-f[e-1]<(CUBE?active_x:R)))
                $fatal(1,"panel spacing id=%0d t=%0d",id,t);
            if (e>1 && !CUBE && f[e]-f[e-2]<M+(R-1)*L)
                $fatal(1,"premature W reuse id=%0d t=%0d",id,t);
            if (e==0) first_b=t;
            launched++;
        end
        for (int x=0;x<X;x++) begin
            e=seen_b[x]/count;
            d=count-1-seen_b[x]%count;
            need=(x<active_x && e<launched && t==f[e]+x-d);
            if (north_v[x]!==need || (need && north_d[3*x+:3]!==d[2:0]))
                $fatal(1,"north control id=%0d t=%0d x=%0d d=%0d got=%b/%d want=%b",id,t,x,d,north_v[x],north_d[3*x+:3],need);
            if (need) begin
                for (int lane=0;lane<D*J;lane++) begin
                    inner=panel_q(e)*S+d*D+lane/J;
                    col=panel_b(e)*P+x*J+lane%J;
                    z=b_at(inner,col);
                    want=inner<K ? b_img[z/64][16*(z%64)+:16] : 0;
                    got=north_b[16*((CUBE?0:x)*D*J+lane)+:16];
                    if (inner<K && t<db+z/64) $fatal(1,"north before source");
                    if (got!==want)
                        $fatal(1,"B id=%0d t=%0d e=%0d x=%0d B[%0d,%0d] got=%h want=%h",id,t,e,x,inner,col,got,want);
                end
                seen_b[x]++;
            end
        end
    endtask

    task automatic check_west;
        int e, row, inner, z;
        bit need;
        reg [15:0] want, got;
        for (int y=0;y<R;y++) begin
            e=seen_a[y]/u;
            row=seen_a[y]%u;
            need=(e<launched && t==f[e]+row+(CUBE?y:y*L));
            if (west_v[y]!==need)
                $fatal(1,"west control id=%0d t=%0d y=%0d got=%b want=%b",id,t,y,west_v[y],need);
            if (need) begin
                if (first_a<0) first_a=t;
                if (CUBE) row=row*R+y;
                for (int i=0;i<D;i++) begin
                    inner=panel_q(e)*S+(CUBE?0:y*D)+i;
                    z=a_at(row,inner);
                    want=inner<K ? a_img[z/64][16*(z%64)+:16] : 0;
                    got=west_a[16*(y*D+i)+:16];
                    if (inner<K && t<da+z/64) $fatal(1,"west before source");
                    if (got!==want)
                        $fatal(1,"A id=%0d t=%0d e=%0d y=%0d A[%0d,%0d] got=%h want=%h",id,t,e,y,row,inner,got,want);
                end
                seen_a[y]++;
            end
        end
    endtask

    task automatic check_returns;
        int e, x, y, row, col, start_k, acc;
        bit need;
        shortreal scaled;
        for (int p=0;p<PORTS;p++) begin
            e=seen_ps[p]/u;
            row=seen_ps[p]%u;
            x=p%X;
            y=p/X;
            need=(x<active_x && e<launched && t==f[e]+row+x+(CUBE?y+L:R*L));
            if (ps_v[p]!==need || expected_ps_v[p]!==need)
                $fatal(1,"return id=%0d t=%0d p=%0d rtl=%b mesh=%b want=%b",id,t,p,ps_v[p],expected_ps_v[p],need);
            if (need) begin
                if (first_sum<0) first_sum=t;
                last_sum=t;
                if (CUBE) row=row*R+y;
                start_k=panel_q(e)*S;
                for (int j=0;j<J;j++) begin
                    col=panel_b(e)*P+x*J+j;
                    acc=0;
                    for (int h=start_k;h<start_k+S && h<K;h++)
                        acc+=aa[row*K+h]*bb[col*K+h];
                    scaled=$itor(acc)/64.0;
                    if (ps_data[32*(p*J+j)+:32]!==$shortrealtobits(scaled))
                        $fatal(1,"partial id=%0d t=%0d e=%0d row=%0d col=%0d got=%h want=%h",
                            id,t,e,row,col,ps_data[32*(p*J+j)+:32],$shortrealtobits(scaled));
                end
                seen_ps[p]++;
                ps_words+=J;
            end
        end
    endtask

    task automatic check_output;
        if ($isunknown({out_valid,done})) $fatal(1,"unknown C control id=%0d t=%0d",id,t);
        if (out_valid) begin
            if (outputs>=M*N/(OB/4)) $fatal(1,"extra output id=%0d t=%0d",id,t);
            if (first_out<0) first_out=t;
            last_out=t;
            for (int w=0;w<OB/128;w++) begin
                int i;
                i=outputs*(OB/128)+w;
                if (out_data[1024*w+:1024]!==gold[i])
                    for (int j=0;j<32;j++) if (out_data[1024*w+32*j+:32]!==gold[i][32*j+:32])
                        $fatal(1,"C id=%0d t=%0d row=%0d col=%0d got=%h want=%h",id,t,(32*i+j)/N,(32*i+j)%N,
                            out_data[1024*w+32*j+:32],gold[i][32*j+:32]);
            end
            outputs++;
        end
    endtask

    task automatic check_completion;
        if (launched!=panels || ps_words!=M*N*qn || outputs*OB!=M*N*4 ||
            t<da+a_beats-1 || t<db+b_beats-1 || last_out<last_sum)
            $fatal(1,"count id=%0d t=%0d panels=%0d ps=%0d beats=%0d",id,t,launched,ps_words,outputs);
        for (int y=0;y<R;y++) if (seen_a[y]!=panels*u) $fatal(1,"A count y=%0d",y);
        for (int x=0;x<X;x++)
            if (seen_b[x]!=(x<active_x?panels*(CUBE?1:R):0)) $fatal(1,"B count x=%0d",x);
        for (int p=0;p<PORTS;p++)
            if (seen_ps[p]!=((p%X)<active_x?panels*u:0)) $fatal(1,"PS count p=%0d",p);
        $fdisplay(logfd,"%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d,%0d",
            id,M,N,K,ac,bc,da,db,da+a_beats-1,db+b_beats-1,first_a,first_b,f[panels-1],
            first_sum,last_sum,first_out,last_out,t,panels,ps_words,outputs,M*N*K,OB);
        $fflush(logfd);
    endtask

    // The stimulus file advances at slot_free. The reference file advances
    // only after done, so a prefetch never changes the current scoreboard.
    int feeds, streamfd, feed_start, freed, last_read, start_time, prev_done;
    reg [1023:0] fa[0:255], fb[0:255];

    task automatic next_feed(input int first);
        feed_start=first;
        for (int i=0;i<a_beats;i++)
            if ($fscanf(feeds,"%h",fa[i])!=1) $fatal(1,"feed A");
        for (int i=0;i<b_beats;i++)
            if ($fscanf(feeds,"%h",fb[i])!=1) $fatal(1,"feed B");
    endtask

    task automatic drive;
        int beat;
        beat=t-feed_start;
        a_valid=beat>=0 && beat<a_beats;
        b_valid=beat>=0 && beat<b_beats;
        a_data=a_valid ? fa[beat] : '0;
        b_data=b_valid ? fb[beat] : '0;
    endtask

    initial begin
        feeds=$fopen("inputs.txt","r");
        fd=$fopen("vectors.txt","r");
        logfd=$fopen("timing.csv","w");
        streamfd=$fopen("stream.csv","w");
        if (!feeds || !fd || !logfd || !streamfd || $fscanf(fd,"%d",trials)!=1 || trials!=324)
            $fatal(1,"files");
        $fdisplay(logfd,"id,M,N,K,a_col,b_col,a0,b0,a_last,b_last,first_west,first_north,last_F,first_ps,last_ps,first_out,last_out,done,panels,ps_words,out_beats,macs,out_bytes");
        $fdisplay(streamfd,"id,chain_index,start,slot_free,interval");
        a_data='0; b_data='0;
        repeat (4) @(negedge clk);
        rst_n=1;
        for (id=0;id<trials;id++) begin
            chain_index=id%3;
            read_case();
            if (!chain_index) begin
                t=-1; prev_done=-1;
                next_feed(0);
            end
            for (int i=0;i<a_beats;i++) if (fa[i]!==a_img[i]) $fatal(1,"feed sequence A");
            for (int i=0;i<b_beats;i++) if (fb[i]!==b_img[i]) $fatal(1,"feed sequence B");
            da=feed_start; db=feed_start;
            start_time=t; freed=-1; last_read=-1;
            for (;t<8192;t++) begin
                start=(t==start_time);
                drive(); // Do not interrupt the new train at either done or start.
                @(posedge clk);
                if ($isunknown(slot_free)) $fatal(1,"slot_free unknown");
                if (dut.af || dut.bf) begin
                    if (freed>=0 && !preload && dut.af)
                        $fatal(1,"late current A read id=%0d t=%0d",id,t);
                    if (freed<0) last_read=t;
                end
                if (slot_free) begin
                    if (freed>=0 || t!=last_read+1 || a_valid || b_valid)
                        $fatal(1,"slot id=%0d t=%0d last_read=%0d",id,t,last_read);
                    freed=t;
                    if (preload) next_feed(t+1);
                end
                check_north();
                check_west();
                check_returns();
                check_output();
                if (done) begin
                    if (freed<0 || !out_valid || t!=last_out)
                        $fatal(1,"done before release/output id=%0d",id);
                    check_completion();
                    $fdisplay(streamfd,"%0d,%0d,%0d,%0d,%0d",id,chain_index,start_time,freed,t-prev_done);
                    $fflush(streamfd);
                    prev_done=t;
                    break;
                end
                @(negedge clk);
            end
            if (t==8192) $fatal(1,"timeout id=%0d",id);
            @(negedge clk);
            t++;
        end
        a_valid=0; b_valid=0;
        repeat (8) begin
            @(posedge clk);
            if ({out_valid,ps_v,north_v,west_v,slot_free}!=='0) $fatal(1,"traffic after final done");
        end
        $fclose(logfd); $fclose(streamfd); $fclose(fd); $fclose(feeds);
        $display("PASS stream tests=%0d cube=%0d R=%0d X=%0d D=%0d J=%0d OB=%0d",trials,CUBE,R,X,D,J,OB);
        $finish;
    end
endmodule
