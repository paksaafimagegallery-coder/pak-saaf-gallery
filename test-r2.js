// Quick R2 connection test - run:  node test-r2.js
require('dotenv').config();
const { S3Client, ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');

const s3 = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_KEY
  }
});

(async () => {
  try {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: process.env.R2_BUCKET_NAME }));
    console.log('✅ R2 CONNECTION OK - bucket reachable, objects:', r.KeyCount ?? 0);
    const testKey = 'connection-test.txt';
    await s3.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: testKey, Body: 'pak-saaf test' }));
    console.log('✅ WRITE OK - test file uploaded');
    await s3.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: testKey }));
    console.log('✅ DELETE OK - test file removed');
    console.log('🎉 R2 IS FULLY READY FOR VIDEOS');
  } catch (e) {
    console.log('❌ R2 FAILED:', e.message);
    console.log('Check: R2_ENDPOINT (ends with r2.cloudflarestorage.com), keys, bucket name.');
  }
})();
