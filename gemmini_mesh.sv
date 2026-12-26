module gemmini_mesh #(parameter int ROWS=2,COLS=2,TREES=1)(
 input logic clk,rst_n,
 input mesh_scale_pkg::a_packet_t a_west[0:ROWS-1],
 input logic [ROWS-1:0] a_valid_west,
 input mesh_scale_pkg::b_packet_t b_north[0:COLS*TREES-1],
 input logic [COLS*TREES-1:0] b_valid_north,
 input logic [COLS*TREES-1:0][7:0] dest_north,
 output logic [COLS*TREES-1:0][31:0] result,
 output logic [COLS*TREES-1:0] result_valid,
 output logic [ROWS*COLS*TREES-1:0] protocol_error,
 output mesh_scale_pkg::result_meta_t result_meta[0:COLS-1]
);
  mesh_ws #(.ROWS(ROWS), .COLS(COLS), .TREES(TREES),
            .DATAFLOW(mesh_scale_pkg::GEMMINI_WS)) u_mesh (.*);
endmodule
