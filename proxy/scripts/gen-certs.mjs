import forge from 'node-forge';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Output directory: first CLI arg, else the package-relative certs/ dir.
// Callers that know the runtime location (the CLI) pass it explicitly so the
// generated certs land where the proxy actually reads them.
const outArg = process.argv[2];
const certsDir = outArg ? path.resolve(outArg) : path.resolve(__dirname, '..', 'certs');

// Create the certs directory if it doesn't exist (needed on first run on any OS)
if (!fs.existsSync(certsDir)) {
  fs.mkdirSync(certsDir, { recursive: true });
  console.log(`Created directory: ${certsDir}`);
}

const DNS_NAMES = ['localhost', 'cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com'];
const now = new Date();

function makeCert(publicKey, subject, issuer, signingKey, extensions) {
  const c = forge.pki.createCertificate();
  c.publicKey = publicKey;
  c.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(15));
  c.validity.notBefore = new Date(now.getTime() - 86400000);
  c.validity.notAfter = new Date(now.getTime() + 365 * 86400000);
  c.setSubject([{ name: 'commonName', value: subject }]);
  c.setIssuer([{ name: 'commonName', value: issuer }]);
  c.setExtensions(extensions);
  c.sign(signingKey, forge.md.sha256.create());
  return c;
}

// Name constraints: the CA is only valid for the hostnames the proxy serves.
const { asn1 } = forge;
const nameConstraints = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
  asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
    ...DNS_NAMES.map(n => [2, n]),
    [7, '\x7f\x00\x00\x01\xff\xff\xff\xff'],
    [7, '\x00'.repeat(15) + '\x01' + '\xff'.repeat(16)],
  ].map(([type, value]) => asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    asn1.create(asn1.Class.CONTEXT_SPECIFIC, type, false, value),
  ]))),
]);

// Throwaway CA. Its private key is never written to disk, so nothing else can
// be signed with it once this script exits.
const CA_NAME = 'localhost (Antigravity Proxy CA)';
const caKeys = forge.pki.rsa.generateKeyPair(2048);
const caCert = makeCert(caKeys.publicKey, CA_NAME, CA_NAME, caKeys.privateKey, [
  { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
  { name: 'keyUsage', keyCertSign: true, critical: true },
  { id: '2.5.29.30', critical: true, value: asn1.toDer(nameConstraints).getBytes() },
]);

const keys = forge.pki.rsa.generateKeyPair(2048);
const cert = makeCert(keys.publicKey, 'localhost', CA_NAME, caKeys.privateKey, [
  { name: 'basicConstraints', cA: false },
  { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
  { name: 'extKeyUsage', serverAuth: true },
  {
    name: 'subjectAltName',
    altNames: [
      ...DNS_NAMES.map(value => ({ type: 2, value })),
      { type: 7, ip: '127.0.0.1' },
      { type: 7, ip: '::1' },
    ],
  },
]);

fs.writeFileSync(path.join(certsDir, 'ca.pem'), forge.pki.certificateToPem(caCert));
fs.writeFileSync(path.join(certsDir, 'cert.pem'), forge.pki.certificateToPem(cert));
fs.writeFileSync(path.join(certsDir, 'key.pem'), forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });

console.log('TLS certs generated:');
console.log(`  cert: ${path.join(certsDir, 'cert.pem')}`);
console.log(`  key:  ${path.join(certsDir, 'key.pem')}`);
