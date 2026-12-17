"""Pair the two actual Next implementations at their identical input boundaries.
Only run in a disposable checkout, after verifying both versions by digest.
"""
from hashlib import sha256
from pathlib import Path
import sys

def read(path, digest):
    data = Path(path).read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError('Wrong trace implementation')
    return data.decode()

def section(s, start, end):
    i = s.index(start)
    return s[i:s.index(end, i)]

def once(s, old, new):
    if not old or s.count(old) != 1:
        raise ValueError('Ambiguous probe location')
    return s.replace(old, new)

support = r"""
const auditAssert = require('node:assert/strict');
const auditHash = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
function auditRow(row) {
    require('node:fs').appendFileSync(process.env.TRACE_AUDIT_LOG, JSON.stringify(row) + '\n');
}
function auditEntries(entries) {
    const digest = require('node:crypto').createHash('sha256');
    let edges = 0;
    for (const [entry, files] of entries) {
        edges += files.size;
        digest.update(JSON.stringify([entry,Array.from(files)]));
    }
    return {entries: entries.size,edges,digest:digest.digest('hex')};
}
"""
def plugin(stock, candidate):
    def graph(source):
        return section(source,"await finishModulesSpan.traceChild('collect-traced-files')",
                       "\n            }).then(()=>callback()")
    def assets(source):
        return section(source,"                const finalFiles = [];","                compilation.emitAsset(traceOutputName,")
    # Hash each ordered graph separately, releasing the temporary maps before
    # creating the next. Same loader map, reasons, paths and compilation.
    result = once(candidate,graph(candidate),"""
                auditAssert.equal(this.entryTraces.size, 0);
                const auditStart = performance.now();
                """ + graph(stock) + """
                const referenceMs = performance.now() - auditStart;
                const reference = auditEntries(this.entryTraces);
                this.entryTraces = new Map();
                const trialStart = performance.now();
                """ + graph(candidate) + """
                const candidateMs = performance.now() - trialStart;
                auditAssert.deepEqual(auditEntries(this.entryTraces),reference);
                auditRow({part:'graph',...reference,referenceMs,candidateMs});""")
    result = once(result,assets(candidate),"""
                const auditStart = performance.now();
                const reference = await (async ()=>{
                    var _this_entryTraces_get;
""" + assets(stock) + """
                    return finalFiles;
                })();
                const referenceMs = performance.now() - auditStart;
                const trialStart = performance.now();
""" + assets(candidate) + """
                const candidateMs = performance.now() - trialStart;
                auditAssert.deepEqual(finalFiles,reference);
                auditRow({part:'asset',edges:finalFiles.length,referenceMs,candidateMs});
""")
    return once(result,'"use strict";','"use strict";\n'+support)

def worker(stock, candidate):
    def routes(source):
        return section(source,'                const curTracedFiles = new Set();',
                       '                await _promises.default.writeFile(traceOutputPath,')
    result = once(candidate,'const chunkPaths = new Set(chunksToTrace);',"""
            const chunkPaths = new Set(chunksToTrace);
            let membership = 0;
            const confirmedChunk = (file)=>{
                const trial = chunkPaths.has(file);
                auditAssert.equal(trial, chunksToTrace.includes(file));
                ++membership;
                return trial;
            };
            const oracleIgnore = new Map();
""")
    result = once(result, '!chunkPaths.has(', '!confirmedChunk(')
    # Independent caches see the same sequence of routes and the same exact
    # input object. Compare order before sorting or serialization.
    reference = routes(stock).replace('cachedLookupIgnoreRoutes','oracleIgnore')
    result = once(result,routes(candidate),"""
                const auditStart = performance.now();
                const reference = (()=>{
""" + reference + """
                    return Array.from(curTracedFiles);
                })();
                const referenceMs = performance.now() - auditStart;
                const trialStart = performance.now();
""" + routes(candidate) + """
                const candidateMs = performance.now() - trialStart;
                auditAssert.deepEqual(Array.from(curTracedFiles), reference);
                auditRow({part:'route',edges:reference.length,referenceMs,candidateMs,
                    name:auditHash(_path.default.relative(distDir,traceOutputPath)),
                    digest:auditHash(JSON.stringify({...existingTrace,files:reference.sort()}))});
""")
    result = once(result,'        }\n        const moduleTypes = [',"""
            auditRow({part:'membership',membership,chunks:chunksToTrace.length});
        }
        const moduleTypes = [""")
    result = once(result,'        minimalServerTracedFilesSorted.sort();',"""
        minimalServerTracedFilesSorted.sort();
        for (const [file,files] of [[nextServerTraceOutput,serverTracedFilesSorted],
            [nextMinimalTraceOutput,minimalServerTracedFilesSorted]]) {
            auditRow({part:'server',edges:files.length,name:auditHash(_path.default.relative(distDir,file)),
                digest:auditHash(JSON.stringify({version:1,files}))});
        }""")
    return once(result,'"use strict";','"use strict";\n'+support)

if __name__=='__main__':
    saved, build = map(Path,sys.argv[1:])
    for path, transform, original, trial in [
        ('webpack/plugins/next-trace-entrypoints-plugin.js',plugin,
         '5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9',
         'aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c'),
        ('collect-build-traces.js',worker,
         'bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae',
         '36ad99cc6260ed24fd72bf5d413b858d7ad36c2610cf6dc9ac9c55e2c66911ad')]:
        dest=build/path
        dest.write_text(transform(read(saved/dest.name, original),read(dest, trial)))
