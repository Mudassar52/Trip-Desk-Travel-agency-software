/** S3-compatible durable storage (AWS S3, Cloudflare R2, Backblaze B2, MinIO...). `client` is an @aws-sdk/client-s3 S3Client; `commands` are its command classes
 *  (injected so tests can use a fake). Files are stored under random keys and never made public: downloads always go through the authenticated API. */
function createS3Storage({ client, commands, bucket }) {
  if (!client || !commands || !bucket) throw new Error('S3 storage needs client, commands and bucket');
  return {
    kind: 's3',
    async put(key, buf, mime) { await client.send(new commands.PutObjectCommand({ Bucket: bucket, Key: key, Body: buf, ContentType: mime || 'application/octet-stream', ServerSideEncryption: undefined })); },
    async get(key) { const r = await client.send(new commands.GetObjectCommand({ Bucket: bucket, Key: key })); const chunks = []; for await (const c of r.Body) chunks.push(Buffer.from(c)); return Buffer.concat(chunks); },
    async delete(key) { await client.send(new commands.DeleteObjectCommand({ Bucket: bucket, Key: key })); }
  };
}
/** Builds the real client from the validated config (config.s3). Requires `npm install @aws-sdk/client-s3`. */
function s3FromConfig(c) {
  const sdk = require('@aws-sdk/client-s3');
  const client = new sdk.S3Client({ region: c.region, endpoint: c.endpoint || undefined, forcePathStyle: !!c.forcePathStyle, credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } });
  return createS3Storage({ client, commands: sdk, bucket: c.bucket });
}
module.exports = { createS3Storage, s3FromConfig };
