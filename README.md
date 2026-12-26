# mesh_rtl
基于多精度 K16/K8 MAC Tree（BF16/FP16/FP8/FP4）的参数化 SystemVerilog 矩阵计算阵列 RTL，包含类 Cube Core-WS 与类 Gemmini-WS 两种权重驻留双缓冲数据流。

一套 SystemVerilog 实现支持两种数据流。每个 Tile 共享一条 A 输入，包含多棵独立的混合精度 MAC Tree。每棵树有两页驻留权重，支持同拍写入旁路。阵列的尺寸和数据流在编译时确定。

## 编译与测试

在仓库根目录执行。综合或集成时选择一个顶层和一份文件清单。

```sh
verilator --lint-only --top-module cube_scale_mesh -GROWS=3 -GCOLS=2 -GTREES=2 -f files.f
verilator --lint-only --top-module gemmini_mesh -GROWS=2 -GCOLS=3 -GTREES=1 -f files_k8.f
python3 tests/run.py
```

测试需要 Python 3.9+、Verilator 5、C++ 编译器和 Make。测试台同时实例化两个顶层，在 2×2 双树阵列上检查 BF16 点积、双页切换、尾列屏蔽、结果时刻、标签和越界错误。综合清单只包含设计源文件。

| 文件 | 用途 |
|---|---|
| [mesh_ws.sv](mesh_ws.sv) | 共用阵列连线、北口检查和输出选择 |
| [mesh_tile.sv](mesh_tile.sv) | A 转发、双页权重、发射控制和 MAC Tree |
| [cube_scale_mesh.sv](cube_scale_mesh.sv) | Cube Core 接口，选择 `CUBE_WS` |
| [gemmini_mesh.sv](gemmini_mesh.sv) | Gemmini 接口，选择 `GEMMINI_WS` |
| [files.f](files.f) / [files_k8.f](files_k8.f) | 分别编译 K16 / K8，二选一 |
| [tests/mesh_tb.sv](tests/mesh_tb.sv) | 独立仿真入口和逐拍检查 |

## 参数与接口

`ROWS`、`COLS`、`TREES` 分别表示物理行、物理列、每 Tile 的树数，默认 2、2、1。三者均为正整数，`COLS × TREES ≤ 32`。Gemmini 另有 `ROWS ≤ 256`。总树数为 `ROWS × COLS × TREES`。例如 3×2 双树共 12 棵。

两个顶层均接受 `#(.ROWS(3), .COLS(2), .TREES(2))`。直接使用公共模块时，另传 `.DATAFLOW(mesh_scale_pkg::GEMMINI_WS)` 或 `.DATAFLOW(mesh_scale_pkg::CUBE_WS)`，后者为默认值。Cube 模式的 `dest_north` 接零。两个兼容顶层可在同一库中实例化，切换数据流需要重新展开。

| 接口 | 约定 |
|---|---|
| `a_west[r]` | 每行一包，`a_valid_west[r]` 有效时采样，向东每跳一拍 |
| `b_north[z]` | 每列每树一包，`z=c*TREES+j`，由 `b_valid_north[z]` 标记 |
| `dest_north[z]` | Gemmini 目标权重行，8 位。越界有效包被丢弃并置首行对应错误位 |
| `result`、`result_valid` | 每树独立 32 位结果，按有效位采样 |
| `result_meta` | 同一 Tile 的树共享标签、面板号、页号、有效 C/D 格式 |
| `protocol_error` | 每树一位，编号 `(r*COLS+c)*TREES+j`，保持到复位 |
| `rst_n` | 异步低有效，清除在途有效位、权重有效位和错误 |

行 r、列 c、树 j 均从零开始。`a_west.columns[z]` 使能对应树。标签从高到低为 task、m、b、q 各 16 位。列号为 `b*(COLS*TREES)+z`。B 的 panel 与 page 必须匹配 A。外部负责错峰、尾部补零、列掩码和跨面板累加。

## 数据流和时序

以面板首发拍 F、面板内第 i 条 A 为例，L=8，II=1。拍号按下游采样沿计算。

| | Cube Core | Gemmini |
|---|---|---|
| 物理行 | 不同 M 行，m=ROWS*i+r | 同一 m 的不同 K 段 |
| 北口 B | F+c 注入，沿列复制驻留 | 目标行 d 在 F+c−d 注入，先发送底行，F≥ROWS−1 |
| 西口 A | F+r+i | F+r×L+i |
| Tile 发射 | F+r+c+i | F+r×L+c+i |
| C 输入 | 每棵树接零 | 首行接零，后续行使用上排 D |
| 返回拍 | F+r+c+i+L | F+ROWS×L+c+i |
| 结果索引 | (r×COLS+c)×TREES+j | c×TREES+j，仅底行 |
| 元数据索引 | r×COLS+c | c |

Cube 北口允许多列并行注入。单列带宽调度下，连续面板间隔至少为 max(ceil(M/ROWS), COLS)。Gemmini 上下行必须使用相同标签、面板、页、列掩码和有效 C/D 格式。连续发射 M 条 A 时，同一页再次使用需满足 `F_new ≥ F_old + M_old + (ROWS−1)*L`。有气泡时按最后一次读拍安排覆盖。

## 数值格式

| 清单 | A/B 各自位宽 | BF16 / FP16 | QMMA | OMMA |
|---|---:|---:|---:|---:|
| files.f | 256 | 16 | 16 / 32 | 64 |
| files_k8.f | 128 | 8 | 8 / 16 | 32 |

两种核均排除 FP6。原接口的 `k16` 表示 QMMA 短模式，缩放 QMMA 使用长模式。FP32 输出向零截断，FP16/BF16 输出按最近值、尾数偶数优先舍入。OMMA、缩放 QMMA 和请求 BF16 输出的普通 QMMA 使用 FP32。Gemmini 每行按有效 C/D 格式编码后传至下行。跨面板的外部加法与逐段 C/D 可能产生不同位型。

包字段定义见 [K16](k16/mesh_scale_pkg.sv) 和 [K8](k8/mesh_scale_pkg.sv)。流水线默认布局为 00031121。
