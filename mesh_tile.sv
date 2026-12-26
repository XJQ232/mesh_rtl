module mesh_tile #(
 parameter int ROW=0, COL=0, TREES=1,
 parameter int DATAFLOW=mesh_scale_pkg::CUBE_WS
)(
 input logic clk,rst_n,
 input mesh_scale_pkg::a_packet_t a_west,
 input logic a_valid_west,
 output mesh_scale_pkg::a_packet_t a_east,
 output logic a_valid_east,
 input mesh_scale_pkg::b_packet_t b_north[0:TREES-1],
 input logic [TREES-1:0] b_valid_north,
 input logic [TREES-1:0][7:0] dest_north,
 output logic [TREES-1:0][7:0] dest_south,
 input logic [TREES-1:0][31:0] psum_north,
 input logic [TREES-1:0] psum_valid,
 input mesh_scale_pkg::result_meta_t psum_meta,
 output mesh_scale_pkg::b_packet_t b_south[0:TREES-1],
 output logic [TREES-1:0] b_valid_south,
 output logic [TREES-1:0][31:0] result,
 output logic [TREES-1:0] result_valid,protocol_error,
 output mesh_scale_pkg::result_meta_t result_meta
);
 import mesh_scale_pkg::*;
 result_meta_t meta_pipe[0:L-1];
 // A and its metadata are shared once per Tile, B/pages remain per tree.
 always_ff @(posedge clk) if(rst_n) begin
   if(a_valid_west) a_east<=a_west;
   meta_pipe[0]<='{tag:a_west.tag,panel:a_west.panel,page:a_west.page,cd_format:effective_cd(a_west)};
   for(int p=1;p<L;p++) meta_pipe[p]<=meta_pipe[p-1];
 end
 always_ff @(posedge clk or negedge rst_n)
   if(!rst_n) a_valid_east<=0;
   else a_valid_east<=a_valid_west;
 assign result_meta=meta_pipe[L-1];
 for(genvar j=0;j<TREES;j++) begin:g_tree
   b_packet_t weights[0:1],selected;
   logic [1:0] weight_valid;
   logic match_weight,requested,issue,local_write,aligned;
   logic forward_weight, route_error;
   logic [31:0] addend;
   // Constant generate branches select the data path at elaboration.
   if (DATAFLOW == GEMMINI_WS) begin : g_gemmini
     assign local_write = b_valid_north[j] && dest_north[j] == ROW[7:0];
     assign forward_weight = b_valid_north[j] && dest_north[j] > ROW[7:0];
     assign aligned = psum_valid[j] && (ROW == 0 ||
         (psum_meta.tag == a_west.tag && psum_meta.panel == a_west.panel &&
          psum_meta.page == a_west.page && psum_meta.cd_format == effective_cd(a_west)));
     assign route_error = ROW != 0 && ((psum_valid[j] != requested) ||
         (b_valid_north[j] && dest_north[j] < ROW[7:0]));
     assign addend = psum_north[j];
   end else begin : g_cube
     assign local_write = b_valid_north[j];
     assign forward_weight = b_valid_north[j];
     assign aligned = 1'b1;
     assign route_error = 1'b0;
     assign addend = 32'b0;
   end
   always_comb begin
     selected=weights[a_west.page];
     match_weight=weight_valid[a_west.page];
     if(local_write && b_north[j].page==a_west.page) begin
       selected=b_north[j];match_weight=1;
     end
     match_weight=match_weight && selected.panel==a_west.panel;
   end
   assign requested=a_valid_west && a_west.columns[COL*TREES+j];
   assign issue=rst_n && requested && match_weight && aligned;
   always_ff @(posedge clk) if(rst_n && b_valid_north[j]) begin
     if(local_write) weights[b_north[j].page]<=b_north[j];
     if(forward_weight) begin
       b_south[j]<=b_north[j];
       dest_south[j]<=dest_north[j];
     end
   end
   always_ff @(posedge clk or negedge rst_n) begin
     if(!rst_n) begin
       weight_valid<=0;b_valid_south[j]<=0;protocol_error[j]<=0;
     end else begin
       b_valid_south[j]<=forward_weight;
       if(local_write) weight_valid[b_north[j].page]<=1;
       if ((requested && (!match_weight || !aligned)) || route_error)
         protocol_error[j] <= 1'b1;
     end
   end
   mac_tree_core #(.WIDE(1),.P0(P0),.P1(P1),.P2(P2),.P3(P3),.P4(P4),.P5(P5),.P6(P6),.P7(P7)) u_mac_tree(
     .clk,.rst_n,.in_valid(issue),.a(a_west.data),.b(selected.data),.c(addend),
     .family(a_west.family),.format_a(a_west.format_a),.format_b(selected.format_b),
     .cd_format(a_west.cd_format),.scale_a(a_west.scale_a),.scale_b(selected.scale_b),
     .k16(a_west.k16),.scaled(a_west.scaled),.block16(a_west.block16),.ue4m3(a_west.ue4m3),
     .out_valid(result_valid[j]),.result(result[j]));
 end
endmodule
