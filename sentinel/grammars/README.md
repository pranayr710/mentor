# Parser grammars

Prebuilt WebAssembly grammars used by `src/modules/structure/` to read imports:

| File | Grammar |
|---|---|
| `tree-sitter-javascript.wasm` | [tree-sitter-javascript](https://github.com/tree-sitter/tree-sitter-javascript) (MIT) |
| `tree-sitter-typescript.wasm`, `tree-sitter-tsx.wasm` | [tree-sitter-typescript](https://github.com/tree-sitter/tree-sitter-typescript) (MIT) |
| `tree-sitter-python.wasm` | [tree-sitter-python](https://github.com/tree-sitter/tree-sitter-python) (MIT) |

Copied unmodified from the npm package `tree-sitter-wasms@0.1.13`
(<https://github.com/Gregoor/tree-sitter-wasms>, Unlicense), which builds them from the
grammars above. Only these four are kept; the package ships grammars for every language
(about 50 MB). They are loaded with `web-tree-sitter@0.25.10`, which is pinned for ABI
compatibility with these builds.
