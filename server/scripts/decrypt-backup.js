const {unseal,keyBytes}=require('../src/database/cloudBackup');
const [source,destination]=process.argv.slice(2);
if(!source||!destination)throw Error('Usage: node scripts/decrypt-backup.js archive.td restored.zip');
unseal(source,destination,keyBytes(process.env.CLOUD_BACKUP_KEY)).then(()=>console.log('Authenticated archive ready.')).catch(()=>{
  console.error('Could not decrypt. Check key, file integrity, permissions and that the destination does not exist.');process.exitCode=1;
});
