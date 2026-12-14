# Third-party code

Libraries used as they are, each with its licence. Nothing here is loaded from the network, and
none of it is WebAssembly.

| Library | Version | Used for | Licence | Source |
|---|---|---|---|---|
| pako (inflate only) | 2.1.0 | deflate in gzip and in zips read in one pass | MIT and Zlib, header of `pako-inflate.js` | https://github.com/nodeca/pako |
| hyparquet | 1.34.1 | the Parquet preview | MIT, `hyparquet/LICENSE` | https://github.com/hyparam/hyparquet |
| fzstd | 0.1.1 | Zstandard pages in Parquet files | MIT, `fzstd-LICENSE` | https://github.com/101arrowz/fzstd |
| Geist (font) | variable | the popup and pages | SIL Open Font License, `geist/OFL.txt` | https://github.com/vercel/geist-font |

hyparquet: the `src/*.js` files of the npm package `hyparquet-1.34.1.tgz` (SHA-256
`8050b6ce8be0103c9495539334dad851fe68bbed815ad8cdf8da7d34965c47d9`), without `node.js` (it reads
local files through Node's `fs`). Its `asyncBufferFromUrl` is never called: the preview passes the
bytes in itself.

fzstd: `esm/index.mjs` of the npm package `fzstd-0.1.1.tgz` (SHA-256
`5ed2ee2d3439067be211d0093292c708a831045372342c897437e5a4997c45c5`), saved as `fzstd.js` with
one line added at the top naming it.
