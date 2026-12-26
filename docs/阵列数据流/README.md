# 两种 WS 数据流的逐拍对照

先打开 [Cube Core](数据流演示/cube_core.html) 或 [Gemmini](数据流演示/gemmini.html)，点击页面上的 ⇄ 将当前配置带到另一页。用 [行为规格第 7.1 节](阵列数据流行为规格.md#acceptance) 的全 1 小矩阵检查归约方向。取 2×2 mesh、4×4 tile、L=2，任务为 M=1、N=5、K=5。

| 观察点 | [Cube Core-WS](Cube_Core类型数据流/Cube_Core类型数据流.md) | [Gemmini WS](Gemmini类型数据流/Gemmini类型数据流.md) |
| --- | --- | --- |
| 同列的物理行 | 复制相同的 B，各算不同的 m | 分别驻留不同的 K 切片，协作计算同一个 m |
| C[0,0] | t=2 提交 4，t=4 提交 1，阵列外累计为 5 | t=3 顶行的 4 送给下行，t=5 底行提交 5 |
| 阵列外提交 | 10 个部分和 | 5 个部分和 |

逐拍记录见 [Cube Core 轨迹](Cube_Core类型数据流/数据/逐拍轨迹.csv) 和 [Gemmini 设计事件](Gemmini类型数据流/数据/设计逐拍.csv)。两份记录按各自的示例生成。比较网页与硬件时，先核对 tile 几何和延迟。网页的 Gemmini 固定为 4×4 tile，仓库中 BF16 的 K8、K16 核每棵树分别处理 8、16 个元素，L=8。

在本目录用 Python 3 和 Node.js 运行内置回归。脚本会检查两种引擎的数值、拍号和事件，并校验网页的负载估算。

```sh
python -B 数据流演示/verify.py --random-cases 128
```

在网页的“调度约定与 Python 校验”中下载 JSON，再把文件路径作为 `verify.py` 的唯一参数，即可复核自定义任务。
