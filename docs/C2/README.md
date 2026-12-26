# C2 与 C2-Y 外围设计和联调

[原始交付包](C2-Y_MPU_RTL交付.zip)保留了复评中的 7 个文件。包内有规格、网页、脚本和计拍表，SystemVerilog 源码另放在本目录。两版都采用 **4×16 纯 Cube 阵列**，每个 tile 有 4 棵 K16 树，延迟 L=8。时钟目标为 1 GHz。外围负责从命令和 A/B 数据端口到 C 输出与 done 的控制，上游负责 SPM 选择、DMA、总线和指令格式。

|文件|用途|
|---|---|
|[C2 与 C2-Y 逐拍对照](walkthrough.html) · [两版计拍表](comparison.csv)|切换基准与提前导出，分别查看 64³、128³ 的四种布局。表中 `first_out/cold/split` 为基准首出拍、冷启动总拍数和连续命令间隔，`trial_out/trial_cold/trial_split` 为 C2-Y 对应值|
|[离线实现手册](index.html)|双击打开。切换 27 种形状、4 种布局和三连发中的任一条命令，输入 r、c、k 后点事件跳到对应拍。支持浏览器离线使用|
|[18 页 PDF](C2-Y_MPU_RTL实现规格.pdf) · [Markdown 原文](C2-Y_MPU_RTL实现规格.md)|每一节单独一页。包含引脚表、分级流水、地址式、调度状态、联调和签收条件|
|[逐拍参考模型](c2y_ref.py)|Python 3.11 标准库。生成确定的 BF16 激励、阵列端口真值、FP32 输出，并比对实采信号|
|[108 组计拍表](cases.csv)|每行一组。id 是冷启动命令号，F 单元格按调度顺序列出所有面板首发拍。T=done+1，I=done2−done，done2 与 done3 是同一时间轴上的绝对拍号|

## 参考 RTL

两套代码只在结果导出时机上有差异。C2-Y 在第一个行组可以安全读出时启动导出，其余行组随后按输出顺序读取。以 64³、CR 为例，两版均在 t=21 首发，基准版从 t=117 开始输出，C2-Y 从 t=111 开始输出，冷启动总拍数由 181 减至 175。下文的引脚示例、模型和手册使用 C2-Y。

| 版本 | 从本目录读取的文件清单 | 结果控制模块 |
| --- | --- | --- |
| C2 基准 | [c2_base.f](c2_base.f) | [baseline/l0_result.sv](baseline/l0_result.sv) |
| C2-Y | [c2_y.f](c2_y.f) | [rtl/l0_result.sv](rtl/l0_result.sv) |

两份清单择一使用，两个结果模块同名。实例化 [l0_top](rtl/l0_top.sv) 时显式设置 [C2 参数](rtl/parameters.txt) `CUBE=1, R=4, X=16, D=16, J=4, OB=256`，其中 X 的源码默认值是 8。其余模块包括 [A/B 存取与重排](rtl/l0_input.sv)、[累加与旁路](rtl/l0_acc.sv)、[存储包装](rtl/l0_mem.sv) 和 [流水延迟](rtl/l0_delay.sv)。

**接入本仓库阵列前**，先处理 [mesh_ws.sv](../../mesh_ws.sv) 的 `COLS×TREES ≤ 32` 限制。C2 需要 64 个逻辑列，[K16 数据包](../../k16/mesh_scale_pkg.sv) 的 `columns` 只有 32 位。第 03 节的 `array_adapter` 是接口示例。还需将共享北口按列选通、将 B 的 16×4 个元素重排成四个 K16 向量，补齐 A/B 面板号、页号与标签，并对齐每 tile 的四路结果和有效位。

## 复评测试台

[l0_tb.sv](tb/l0_tb.sv) 连接 [mesh_ref.sv](tb/mesh_ref.sv) 行为阵列，用于检查外围。将本目录的清单、`rtl/`、`baseline/` 和 `tb/` 复制到独立仿真运行目录，按以下约定准备输入。

- 运行 `python -B tb_vectors.py "$run_dir"`，由[向量生成脚本](tb_vectors.py)在已有运行目录写入 `inputs.txt` 和 `vectors.txt`。两版共用这批 108 组三连发激励。
- 在运行目录使用选定的 `.f`、两个测试台源文件和顶层 `l0_tb`。编译宏为 `TB_CUBE=1`、`TB_R=4`、`TB_X=16`、`TB_D=16`、`TB_J=4` 和 `TB_OB=256`。
- 仿真还需外部提供 `CW_fp_add` 模型。选择 `L0_FAST` 可使用行为存储。原复评使用 N7 1R1W 宏模型，定义 `L0_VCS` 和 `TSMC_CM_PERIOD=1.000`。本目录未附商业 IP 或工艺库。

## 建议按三步接通

1. **核对纯阵列**。先看[端口](index.html#s02)、[阵列接线](index.html#s03)与[64³ CR 算例](index.html#s12)。核对每列一拍的 A、每排一拍的 B、同拍装权并使用、4 路 K16 结果及八拍延迟。先跑下面的回放示例。
2. **实现外围**。按[命令和单页预装](index.html#s04)到[结果导出](index.html#s11)实现。用模型产生的 ps_data 驱动外围，检查西、北口、预测 ps_v 和结果。确保 N=32 读两行，N=128 读左右两半。
3. **整机联调**。移除测试台对 ps_data 的驱动，接真实阵列。对照[连续输入](index.html#s14)与[验收清单](index.html#s16)检查 108 组三连发、复位、换形和特殊浮点值。交接前请记录真实阵列适配后的归约顺序、舍入方式及有效位来源。

**特别注意**　`north_b` 为各列共享的 1024 位总线，由 `north_v` 选中一列。外围输出 `ps_v` 作为预计有效位，阵列返回 `ps_data`。如果已有阵列另有有效位，两者应分别接线并比对。`slot_free` 释放 A/B 存储，只有 `done` 表示本命令结果全部送完。

## 第一条命令的回放

可直接在本目录运行前两条命令。生成仿真输入和采样文件时，将 `c2y_ref.py` 和 `cases.csv` 一同复制到仿真运行目录并在那里执行。参考模型无需 EDA 环境。

```sh
python -B c2y_ref.py --check
python -B c2y_ref.py --case 64 64 64 --layout CR
python -B c2y_ref.py --case 64 64 64 --layout CR --array-in > array_in.txt
python -B c2y_ref.py --case 64 64 64 --layout CR --pins > pins.csv
```

`array_in.txt` 无表头，每行 9 列，依次为 t、start、m、n、k、west_v、west_a、north_v、north_b。前五列是十进制，后四列是十六进制。预留字段 north_d 固定 0。`pins.csv` 另含完整输入、控制、预计返回和输出，作为人工查错或分模块验证的依据。

下面的 SystemVerilog 是纯阵列测试台示例。`array_adapter` 代表第 03 节约定的适配层，接入时按同事现有阵列端口实现。测试台在下降沿驱动，上升沿按寄存器更新前的值采样。保持 `%h` 的完整宽度，避免使用会去掉前导零的 `%0h`。

```systemverilog
module c2y_array_smoke;
  timeunit 1ns;
  timeprecision 1ps;
  bit clk = 0, rst_n = 0;
  always #500ps clk = ~clk;

  logic start;
  logic [7:0] m, n, k;
  logic [3:0] west_v;
  logic [15:0] north_v;
  logic [1023:0] west_a, north_b;
  wire [63:0] array_ps_v;
  wire [8191:0] ps_data;
  int fi, fo, t, count, next_t;

  array_adapter dut (
    .clk,.rst_n,.start,.m,.n,.k,.west_v,.west_a,
    .north_v,.north_b,.ps_valid(array_ps_v),.ps_data
  );

  initial begin
    {start, m, n, k, west_v, west_a, north_v, north_b} = '0;
    fi = $fopen("array_in.txt","r");
    fo = $fopen("captured.csv","w");
    if (!fi || !fo) $fatal(1,"file open failed");
    $fdisplay(fo,"t,ps_v,ps_data");
    next_t = -1;
    repeat (4) @(posedge clk);
    forever begin
      @(negedge clk);
      count = $fscanf(fi,"%d %d %d %d %d %h %h %h %h",
                      t,start,m,n,k,west_v,west_a,north_v,north_b);
      if (count == -1 && $feof(fi)) break;
      if (count != 9 || t != next_t) $fatal(1,"bad input row %0d",next_t);
      rst_n = 1;
      @(posedge clk);
      $fdisplay(fo,"%0d,%h,%h",t,array_ps_v,ps_data);
      next_t = next_t + 1;
    end
    {start,west_v,north_v} = '0;
    repeat (8) begin
      @(posedge clk);
      if (array_ps_v !== '0) $fatal(1,"unexpected return after done");
    end
    $fclose(fi);
    $fclose(fo);
    $finish;
  end
endmodule
```

若纯阵列没有有效位输出，移除示例中 `.ps_valid(array_ps_v)` 和末尾有效位检查。将表头及 `$fdisplay` 分别改成 `"t,ps_data"` 与 `"%0d,%h",t,ps_data`。比较器会按预测掩码检查数值，这种接法无法单独验证阵列有效位。执行比对时使用和生成激励相同的形状、布局及条数。

```sh
python -B c2y_ref.py --case 64 64 64 --layout CR --compare captured.csv
```

**第一条回放的关键拍**　t=−1 是 start，t=21 首发，t=29 首个返回。t=33 的 tile 18 对应 `ps_data[2431:2304]`，四个结果从高到低应为 `41b6c000 c2c91000 c3d08200 c4280400`。其中 `ps_data[2399:2368]` 是 C[5,10] 的首段点积。接通整个 MPU 后，t=116 的 `out_data[351:320]` 应为 `c42ac900`，t=174 为 done。若比对器报 `(33, 'ps_data', 'slice', 18, ...)`，先查该 tile 的装权和第 0 段返回。

## 扩展到外围和整机

```sh
python -B c2y_ref.py --case 32 32 128 --layout RR --jobs 3 --pins > across_start.csv
python -B c2y_ref.py --case 128 128 128 --layout CR --jobs 3 --pins > full_size.csv
```

|模式|测试台驱动|从被测对象采样|
|---|---|---|
|纯阵列|start、尺寸、西口、北口|实际返回有效位及 ps_data|
|仅外围|start、尺寸、布局、preload、A/B 输入和参考 ps_data|slot_free、west_v/a、north_v/b/d、预测 ps_v、out_valid/data、done|
|整机|start、尺寸、布局、preload、A/B 输入|上述外围信号及内部真实 ps_data，比较实际与预计返回有效位|

保存 CSV 时使用 `pins.csv` 中的原列名，保留 t 列和所采信号，每拍一行。`--compare` 只检查文件包含的列。实采数据应由被测模块产生，不能原样抄入预期信号。三连发使用三套不同的输入。第 2 条在第 1 条 done 前已经开始接收，注意 t=161 的跨 start 用例。

## 验证依据和局限

- 尺寸、布局、调度和金值来自 1 GHz、L=8 的 C2-Y。现有 VCS 归档连接行为阵列，涵盖 324 条命令和 2,016 个面板。脚本已对照归档检查面板、控制记录和向量。网页和引脚 CSV 由模型重建。
- `--check` 可离线核对全表、地址、端口冲突及调度。若有原 C2-Y 仿真运行目录，可用 `python -B c2y_ref.py --archive "$run_dir"` 复查其 VCS 归档。保留 Python 断言。
- C2 基准源码来自复评的 `validation/rtl/C2`，C2-Y 来自 `trials/rtl/C2`。交付包及 PDF 保留原项目的目录说明。本地对照请使用上表中的清单和路径。真实阵列的数值兼容、完整 1 GHz 时序及物理签核仍待集成验证。
