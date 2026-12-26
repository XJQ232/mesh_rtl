module mesh_ws #(
 parameter int ROWS=2, COLS=2, TREES=1,
 parameter int DATAFLOW=mesh_scale_pkg::CUBE_WS,
 localparam int OUT_ROWS=(DATAFLOW==mesh_scale_pkg::GEMMINI_WS) ? 1 : ROWS
)(
 input logic clk,rst_n,
 input mesh_scale_pkg::a_packet_t a_west[0:ROWS-1],
 input logic [ROWS-1:0] a_valid_west,
 input mesh_scale_pkg::b_packet_t b_north[0:COLS*TREES-1],
 input logic [COLS*TREES-1:0] b_valid_north,
 input logic [COLS*TREES-1:0][7:0] dest_north,
 output logic [OUT_ROWS*COLS*TREES-1:0][31:0] result,
 output logic [OUT_ROWS*COLS*TREES-1:0] result_valid,
 output logic [ROWS*COLS*TREES-1:0] protocol_error,
 output mesh_scale_pkg::result_meta_t result_meta[0:OUT_ROWS*COLS-1]
);
 import mesh_scale_pkg::*;
 // The activation mask addresses one logical column per tree.
 if (ROWS < 1 || COLS < 1 || TREES < 1 || COLS*TREES > 32 ||
     (DATAFLOW == GEMMINI_WS && ROWS > 256) ||
     (DATAFLOW != CUBE_WS && DATAFLOW != GEMMINI_WS)) begin : invalid_dimensions
   initial $fatal(1, "Invalid mesh dimensions or dataflow");
 end
 a_packet_t a_link[0:ROWS-1][0:COLS];
 logic av[0:ROWS-1][0:COLS];
 b_packet_t b_link[0:ROWS][0:COLS-1][0:TREES-1];
 logic [TREES-1:0] bv[0:ROWS][0:COLS-1];
 logic [COLS*TREES-1:0] bad_dest, north_error;
 logic [ROWS*COLS*TREES-1:0] tile_error;
 logic [TREES-1:0][7:0] dest[0:ROWS][0:COLS-1];
 logic [TREES-1:0][31:0] psum[0:ROWS][0:COLS-1];
 logic [TREES-1:0] pv[0:ROWS][0:COLS-1];
 result_meta_t pm[0:ROWS][0:COLS-1];
 for(genvar r=0;r<ROWS;r++) begin:g_row
   assign a_link[r][0]=a_west[r];assign av[r][0]=a_valid_west[r];
   for(genvar c=0;c<COLS;c++) begin:g_col
     mesh_tile #(.ROW(r),.COL(c),.TREES(TREES),.DATAFLOW(DATAFLOW)) u_tile(
       .clk,.rst_n,.a_west(a_link[r][c]),.a_valid_west(av[r][c]),
       .a_east(a_link[r][c+1]),.a_valid_east(av[r][c+1]),
       .b_north(b_link[r][c]),.b_valid_north(bv[r][c]),
       .b_south(b_link[r+1][c]),.b_valid_south(bv[r+1][c]),
       .dest_north(dest[r][c]),.dest_south(dest[r+1][c]),
       .psum_north(psum[r][c]),.psum_valid(pv[r][c]),.psum_meta(pm[r][c]),
       .result(psum[r+1][c]),.result_valid(pv[r+1][c]),
       .protocol_error(tile_error[(r*COLS+c)*TREES+:TREES]),
       .result_meta(pm[r+1][c]));
   end
 end
 // Reject invalid destinations before the first tile. Keep the error on
 // the corresponding row-0 tree even when no activation ever arrives.
 for (genvar z=0; z<COLS*TREES; z++) begin: g_check_dest
   assign bad_dest[z] = DATAFLOW == GEMMINI_WS && b_valid_north[z] && ({24'b0, dest_north[z]} >= ROWS);
 end
 if (DATAFLOW == GEMMINI_WS) begin : g_gemmini
   always_ff @(posedge clk or negedge rst_n) begin
     if (!rst_n) north_error <= '0;
     else north_error <= north_error | bad_dest;
   end
   assign protocol_error = tile_error | {{((ROWS-1)*COLS*TREES){1'b0}}, north_error};
 end else begin : g_cube
   assign protocol_error = tile_error;
 end
 for (genvar r=0; r<OUT_ROWS; r++) begin : g_output_row
   localparam int SOURCE_ROW = (DATAFLOW == GEMMINI_WS) ? ROWS : r+1;
   for (genvar c=0; c<COLS; c++) begin : g_output_col
     localparam int BASE = (r*COLS+c)*TREES;
     assign result[BASE+:TREES] = psum[SOURCE_ROW][c];
     assign result_valid[BASE+:TREES] = pv[SOURCE_ROW][c];
     assign result_meta[r*COLS+c] = pm[SOURCE_ROW][c];
   end
 end
 for(genvar c=0;c<COLS;c++) begin:g_north
   assign psum[0][c]=0;assign pv[0][c]='1;assign pm[0][c]=0;
   assign dest[0][c]=dest_north[c*TREES+:TREES];
   assign bv[0][c]=b_valid_north[c*TREES+:TREES] & ~bad_dest[c*TREES+:TREES];
   for(genvar j=0;j<TREES;j++) assign b_link[0][c][j]=b_north[c*TREES+j];
 end
endmodule
