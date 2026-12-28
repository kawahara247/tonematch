# ToneMatch（iPhone だけで動く版）

お手本の曲と自分の録音を比べて、ZOOM G2 FOUR の設定を提案するページです。計算はすべて iPhone の中でします。
録った音・選んだ曲・結果は端末の中に残ります。自分で「バックアップ」を押したときだけ、自分の GitHub の非公開リポジトリに送ります。

https://kawahara247.github.io/tonematch/ を Safari で開き、「ホーム画面に追加」をして、できたアイコンから使います。

ここにあるファイルは自動で作ったものです。**録音や結果を、このリポジトリに入れないでください。**

## 使っているもの

- [Pyodide](https://github.com/pyodide/pyodide)（MPL-2.0）と、`py/`・`tonematch.zip` の Python の部品（ライセンスは各部品の中）
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)（MIT、`ort/`）
- [htdemucs-6s-onnx](https://huggingface.co/StemSplitio/htdemucs-6s-onnx)（MIT、実行時に読み込み）
- [Basic Pitch](https://github.com/spotify/basic-pitch)（Apache-2.0）の学習済みモデルの一部を numpy の形式に変えたもの（ライセンスと NOTICE は `tonematch.zip` の `data/` の中）
- IPAex ゴシック（[IPA フォントライセンス](py/IPA_Font_License_Agreement_v1.0.txt)、`py/ipaexg.ttf`）
