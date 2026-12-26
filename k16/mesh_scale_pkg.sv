package mesh_scale_pkg;
  localparam int CUBE_WS = 0;
  localparam int GEMMINI_WS = 1;
  // Eight pipeline registers across the original arithmetic boundaries.
  localparam int P0=0,P1=0,P2=0,P3=3,P4=1,P5=1,P6=2,P7=1;
  localparam int L=P0+P1+P2+P3+P4+P5+P6+P7;
  typedef struct packed {
    logic [255:0] data;
    logic [63:0] tag; // task_id16,m16,b16,q16
    logic [31:0] panel;
    logic [31:0] columns;
    logic page;
    logic [1:0] family;
    logic [2:0] format_a;
    logic [1:0] cd_format;
    logic k16,scaled,block16,ue4m3;
    logic [31:0] scale_a;
  } a_packet_t;
  typedef struct packed {
    logic [255:0] data;
    logic [31:0] panel;
    logic page;
    logic [2:0] format_b;
    logic [31:0] scale_b;
  } b_packet_t;
  typedef struct packed {
    logic [63:0] tag;
    logic [31:0] panel;
    logic page;
    logic [1:0] cd_format;
  } result_meta_t;
  // Output format selection mirrors only the original decoder's mode contract.
  function automatic logic [1:0] effective_cd(input a_packet_t a);
    if(a.family==1 || (a.family==0 && (a.scaled || a.cd_format==2)))return 0;
    return a.cd_format;
  endfunction
endpackage
