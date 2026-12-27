from pathlib import Path
import hashlib, os, shutil, sys
Q=Path(__file__).resolve().parent
D=Q.parent
T=Q/'t'
pins={
'offline/SHA256SUMS':(33,'38c0194b69024f72ed7ac0f54907e2b2746dd08d6993e8ee518277b5b05a22c7'),
'offline/RUN.sha256':(30,'d4665465be0bee5b9bb5df39383f379e7dce187472d9a5b4c642c2ba638e2def'),
'offline/product/runtime.sha256':(28,'49ff4e3c3206987337034ee9910024105187170c203519657983ea7311385efd')}
host=Path('/Users/didi/.npm-global/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex')
def sha(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def verify(root,n,base=None):
    p=root/n
    assert sha(p)==pins[n][1] and not p.is_symlink(),n
    pairs=[s.split('  ') for s in p.read_text().splitlines()]
    assert len(pairs)==len(set(r for h,r in pairs))==pins[n][0]
    for h,r in pairs:
        f=(base or p.parent)/r
        assert f.is_file() and not f.is_symlink() and f.stat().st_nlink==1 and sha(f)==h,r
    return {r for h,r in pairs}
def check(root):
    for n in pins:
        names=verify(root,n)
        print(n,*pins[n], 'OK')
    assert sha(host)=='80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c'
    print('native',sha(host))
if __name__=='__main__':
    os.umask(0o077)
    check(D)
    if 'copy' in sys.argv:
        T.mkdir()
        shutil.copytree(D/'offline',T/'offline')
        for n in pins:verify(T,n)
        print('standalone source verified')
