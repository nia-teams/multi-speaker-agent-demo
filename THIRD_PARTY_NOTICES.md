# Third-party notices

The application is licensed under MIT. Dependencies retain their respective licenses.

| Component | Source | License |
| --- | --- | --- |
| @nia-teams/agent-core | https://www.npmjs.com/package/@nia-teams/agent-core | MIT |
| @nia-teams/ai | https://www.npmjs.com/package/@nia-teams/ai | MIT |
| ws | https://github.com/websockets/ws | MIT |
| tsx | https://github.com/privatenumber/tsx | MIT |
| sherpa-onnx-node and sherpa-onnx native libraries | https://github.com/k2-fsa/sherpa-onnx | Apache-2.0 |
| ONNX Runtime native inference runtime | https://github.com/microsoft/onnxruntime | MIT |
| 3D-Speaker ERes2Net model | https://github.com/modelscope/3D-Speaker | Apache-2.0 |
| TypeScript | https://github.com/microsoft/TypeScript | Apache-2.0 |
| Node.js type definitions | https://github.com/DefinitelyTyped/DefinitelyTyped | MIT |
| ws and jsdom type definitions | https://github.com/DefinitelyTyped/DefinitelyTyped | MIT |
| jsdom | https://github.com/jsdom/jsdom | MIT |

Setup downloads `eres2net_zh.onnx` from the sherpa-onnx speaker recognition releases.
The release file is `3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx`.
Its size is 39,593,761 bytes and SHA-256 is `1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b`.
The model is not included in the npm package.
The `sherpa-onnx-node` dependency selects a platform-native sherpa-onnx package containing native inference libraries.
Sherpa-onnx code uses the [Apache License 2.0](https://github.com/k2-fsa/sherpa-onnx/blob/master/LICENSE).
ONNX Runtime uses the [MIT License](https://github.com/microsoft/onnxruntime/blob/main/LICENSE), copyright Microsoft Corporation.
Native distributions may include additional components covered by their own licenses and [ONNX Runtime third-party notices](https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt).
The application's MIT license does not replace dependency, native-runtime, or model licenses.
