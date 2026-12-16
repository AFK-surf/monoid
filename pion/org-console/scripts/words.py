from pathlib import Path
import json,sys
root=Path(__file__).resolve().parents[1]
target=root/'packages/org_console/src/words.pion'
out=['// Generated from client/i18n/catalog by scripts/words.py.','fn word(lang : String, key : String) -> String {','  match lang {']
keys=None
for lang in ['zh','zh-TW','ja','ko','en']:
    table=json.loads((root.parent.parent/'client/i18n/catalog'/lang/'org.json').read_text())
    if keys is None: keys=sorted(table)
    if sorted(table)!=keys: sys.exit(lang+' has different keys')
    out.append('    '+('"' +lang+'"' if lang!='en' else '_')+' => match key {')
    for k in keys:
        out.append('      "'+k.removeprefix('org.ui.')+'" => '+json.dumps(table[k],ensure_ascii=False))
    out.extend(['      _ => key','    }'])
text='\n'.join(out+['  }','}'])+'\n'
if '--check' in sys.argv:
    if target.read_text()!=text: sys.exit('run python3 pion/org-console/scripts/words.py')
else: target.write_text(text)
