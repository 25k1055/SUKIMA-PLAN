// VAPID 鍵（通知サーバーの身分証）を作ります。  使い方:  node gen-vapid.mjs
import { webcrypto as crypto } from 'node:crypto';

const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const pub = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
const jwk = await crypto.subtle.exportKey('jwk', privateKey);
const b64u = (u) => Buffer.from(u).toString('base64url');

console.log('\n以下の2つを、順番にコマンドで登録します（値は貼り付けるだけ）。\n');
console.log('1) npx wrangler secret put VAPID_PUBLIC');
console.log('   貼り付ける値:\n   ' + b64u(pub) + '\n');
console.log('2) npx wrangler secret put VAPID_PRIVATE_JWK');
console.log('   貼り付ける値:\n   ' + JSON.stringify(jwk) + '\n');
console.log('※ 2) は秘密の鍵です。人に見せたり、GitHub に置いたりしないでください。\n');
