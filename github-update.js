const fs = require('node:fs');
const path = require('node:path');
const core = require('./update-core');

function repository(source) {
  const url = core.sourceUrl(source);
  const match = /^\/([\w-]+\/[\w.-]+)\/releases\/latest\/download\/update\.json$/.exec(url.pathname);
  if (url.hostname !== 'github.com' || url.search || !match) {
    throw Error('สำหรับ Token ให้ใช้ https://github.com/OWNER/REPO/releases/latest/download/update.json');
  }
  return match[1];
}

function credentials(dir) {
  const file = path.join(dir, 'github-token.json');
  function read() {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  function save(source, token, remove) {
    if (remove && token) throw Error('เลือกใส่ Token ใหม่หรือลบ Token อย่างใดอย่างหนึ่ง');
    if (remove) return fs.rmSync(file, {force:true});
    if (!token) {
      if (read() && read().source !== source) throw Error('กรุณาลบ Token เดิมก่อนเปลี่ยน Source');
      return;
    }
    repository(source);
    if (!/^github_pat_[a-zA-Z0-9_]{20,240}$/.test(token)) throw Error('ต้องใช้ Fine-grained personal access token ของ GitHub');
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({source,token}), {mode:0o600,flag:'wx'});
    try { fs.renameSync(tmp,file); } finally { fs.rmSync(tmp,{force:true}); }
  }
  return {read,save};
}

async function check(source, credential, version, download = core.download) {
  let m, archive;
  if (credential) {
    if (credential.source !== source) throw Error('Source ไม่ตรงกับ Token ที่บันทึกไว้');
    const repo = repository(source);
    const base = 'https://api.github.com/repos/' + repo + '/releases/';
    const api = (endpoint,limit,accept) => download(base + endpoint,limit,0,{token:credential.token,accept});
    const release = JSON.parse(await api('latest', 2*1024*1024, 'application/vnd.github+json'));
    function asset(name,limit) {
      const item = release.assets.find(a => a.name === name);
      if (!Number.isSafeInteger(item?.id) || item.id <= 0) throw Error('ไม่พบไฟล์ใน Release: ' + name);
      return api('assets/' + item.id,limit,'application/octet-stream');
    }
    m = core.manifest(await asset('update.json',128*1024));
    archive = () => {
      const zip = release.assets.find(a => a.browser_download_url === m.url && a.name.endsWith('.zip'));
      if (!zip) throw Error('ZIP ต้องอยู่ใน GitHub Release เดียวกับ update.json');
      return asset(zip.name,64*1024*1024);
    };
  } else {
    m = core.manifest(await download(source,128*1024));
    archive = () => download(m.url);
  }
  if (!core.newer(m.version,version)) throw Error('ไม่มีรุ่นใหม่กว่า (ติดตั้ง ' + version + ' • Source ' + m.version + ')');
  return {m,archive:await archive()};
}
module.exports = {check,credentials};
