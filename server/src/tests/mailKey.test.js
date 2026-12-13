const { randomBytes } = require('node:crypto');
const { ensureServerKey } = require('../email/serverKey');
const { createSecretBox } = require('../email/secretBox');

it('reopens hosted mail and Gemini credentials after redeploy and rejects changed secrets', async () => {
  const env = { JWT_SECRET:randomBytes(32).toString('base64') };
  let salt;
  const rows=[];
  const pool={async query(sql,args){
    if(sql.startsWith('INSERT')) { salt=args[0]; return {}; }
    if(sql.includes('mail_key_salt_v1')) return {rows:salt?[{value:salt}]:[]};
    return {rows};
  }};
  const key=await ensureServerKey(pool,{...env});
  const box=createSecretBox(key);
  rows.push({wrapped:true,value:Buffer.from(box.encrypt('sample')).toString('base64')});
  rows.push({wrapped:false,value:box.encrypt('sample2')});
  expect(await ensureServerKey(pool,{...env})).toBe(key);
  await expect(ensureServerKey(pool,{JWT_SECRET:randomBytes(32).toString('hex')})).rejects.toThrow();
  expect(await ensureServerKey(pool,{EMAIL_ENCRYPTION_KEY:key})).toBe(key);
});
