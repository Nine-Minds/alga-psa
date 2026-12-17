from hashlib import sha256
from pathlib import Path
import sys

source=Path(sys.argv[1])
text=source.read_text()
assert sha256(text.encode()).hexdigest()=='bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae'
begin=text.index('        const serverTracedFiles = new Set();')
trace=text.index('            var _buildTraceContext_chunksTrace;',begin)
emit=text.index('            const reasons = result.reasons;',trace)
end=text.index('    });\n    // apply outputFileTracingIncludes',emit)
tracing=text[trace:emit]
assert tracing.count('const result = await (0, _nft.nodeFileTrace)(chunksToTrace, {')==1
tracing=tracing.replace('const result = await (0, _nft.nodeFileTrace)(chunksToTrace, {','return await (0, _nft.nodeFileTrace)(chunksToTrace, observe({')
assert tracing.endswith('            });\n')
tracing=tracing[:-4]+'}));\n'
render=text[begin:trace]+text[emit:end]
assert render.count('_promises.default.writeFile(')==3
render=render.replace('_promises.default.writeFile(', 'recordTrace(')
source.write_text(text[:begin]+"""
        await require(process.env.NFT_COMPARISON).compare(distDir, async observe => {
"""+tracing+"""
        }, async (result, recordTrace) => {
"""+render+"""
        });
"""+text[end:])
