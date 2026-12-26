`timescale 1ns/1ps
// From MPU/ppa-estimator/scripts/L0_buffer/fp32_add_lane.sv.
// Arithmetic only. No SRAM, feedback mux, exception output or tile control.
module fp32_add_lane (
    input  wire        clk,
    input  wire        rst_n,
    input  wire        in_valid,
    input  wire [31:0] a, b,
    output reg         out_valid,
    output reg  [31:0] sum
);
    reg [31:0] a_q, b_q;
    reg        valid_q;
    wire [31:0] add_result;

    // Binary32 addition, round-to-nearest ties-to-even, denormal and NaN mode (3).
    CW_fp_add #(.sig_width(23), .exp_width(8), .ieee_compliance(3)) add (
        .a(a_q), .b(b_q), .rnd(3'b000), .z(add_result), .status()
    );

    always @(posedge clk) begin
        a_q <= a;
        b_q <= b;
        sum <= add_result;
        valid_q <= rst_n && in_valid;
        out_valid <= rst_n && valid_q;
    end
endmodule
