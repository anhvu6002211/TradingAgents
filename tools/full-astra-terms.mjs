// Local only. The pin protects the exact UTF-8 bytes of the profile JSON (including
// whitespace), NOT the launcher, price list, or a JSON reserialization. A digest is
// integrity evidence, not proof of rates. Never issue a pin from the profile alone.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { estimateCycle, verifyTerms, requireSafe as check } from './full-astra-ledger.mjs';

export const root = realpathSync(fileURLToPath(new URL('../',import.meta.url)));
export const directory = join(root,'.forex-desk','profiles','full-astra-once');
const profile = join(directory,'verified-terms.json');
const trusted = 'C:\\Program Files\\TradingAgents';
const pinFile = join(trusted,'full-astra-once.sha256');
// Independently reviewed copy, provisioned outside this project by the machine
// administrator after verifying every bound. This utility never creates that copy.
const source = join(trusted,'reviewed','verified-terms.json');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function read(path,missing) {
  check(existsSync(path),missing);
  const info = lstatSync(path);
  check(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 1048576 &&
    realpathSync(path).toLowerCase() === path.toLowerCase(),'INVALID_TERMS_PATH');
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  check(Buffer.from(text,'utf8').equals(bytes),'INVALID_TERMS');
  return {bytes,text};
}
function candidate() {
  const file = read(profile,'TERMS_MISSING');
  const p = JSON.parse(file.text);
  if (p.status === 'ESTIMATE_ONLY') {
    const e = estimateCycle(p);
    console.log(`ESTIMATE_ONLY | ${e.chatRequests} chat | input ${e.inputTokens} | output ${e.outputTokens} | base ${Number(e.standardMicroVnd)/1e6} VND | buffered ${Number(e.bufferedMicroVnd)/1e6} VND | not a ceiling`);
    throw Error('BILLING_UNVERIFIED');
  }
  return file;
}
export function loadTerms(symbol) {
  const {text:terms,bytes} = candidate();
  const raw = read(pinFile,'PIN_MISSING').text;
  check(/^[a-f0-9]{64}(?:\r?\n)?$/.test(raw),'PIN_INVALID');
  const pin = raw.trim();
  check(digest(bytes) === pin,'PIN_MISMATCH');
  return {terms,pin,policy:verifyTerms(terms,pin,symbol)};
}
function provision(symbol) {
  const file = candidate();
  check(process.platform === 'win32','INVALID_TERMS_PATH');
  const reviewed = read(source,'TRUSTED_COPY_MISSING');
  const policy = JSON.parse(reviewed.text);
  check(policy.status === 'VERIFIED' && policy.tariffCeilingsVerified === true,'BILLING_UNVERIFIED');
  const pin = digest(reviewed.bytes);
  verifyTerms(reviewed.text,pin,symbol);
  check(file.bytes.equals(reviewed.bytes),'PIN_MISMATCH');
  // Exclusive creation only. Never replace a pin, reset a ledger or elevate privileges.
  check(!existsSync(join(directory,'once.sqlite')),'ALREADY_USED');
  writeFileSync(pinFile,pin+'\n',{encoding:'ascii',flag:'wx',flush:true});
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode,symbol='EURUSDc'] = process.argv.slice(2);
    check(['--verify','--provision'].includes(mode) && process.argv.length <= 4 &&
      ['EURUSDc','GBPUSDc','XAUUSDc','BTCUSDc'].includes(symbol),'INVALID_ARGUMENTS');
    if (mode === '--provision') provision(symbol);
    const {pin} = loadTerms(symbol);
    console.log(`Verified ${symbol} | SHA-256 ${pin} | no requests sent`);
  } catch (e) {
    console.error('BLOCKED:',e.code ?? (/^[A-Z_]+$/.test(e.message) ? e.message : 'INVALID_TERMS'));
    process.exitCode = 1;
  }
}
