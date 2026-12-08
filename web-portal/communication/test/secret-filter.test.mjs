import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets } from '../secret-filter.mjs';

const HOME = 'C:\\Users\\tester';
const run = (text) => redactSecrets(text, { homeDir: HOME });
const types = (r) => r.findings.map((f) => f.type);

const POSITIVES = {
  private_key: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakefakefake\n-----END RSA PRIVATE KEY-----',
  anthropic_key: `chiave sk-ant-${'api03-'}${'A'.repeat(40)} fine`,
  openai_key: `chiave sk-proj-${'ab12'.repeat(8)} fine`,
  github_token: `token ghp_${'a1B2'.repeat(9)} fine`,
  aws_access_key: `id AKIA${'ABCD1234'.repeat(2)} fine`,
  google_api_key: `k AIza${'Sy-_ab12cd'.repeat(3)}Abcde fine`,
  slack_token: 'tok xoxb-1234567890-abcdefghij fine',
  stripe_key: `k sk_live_${'4eC39HqLyjWDarjt'}T1zdp7dc fine`,
  huggingface_token: `tok hf_${'abCD12'.repeat(6)} fine`,
  jwt: 'h eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-xyzXYZ fine',
  bearer_token: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789',
  url_credentials: 'DB postgres://admin:s3cr3tpass@db.local:5432/app fine',
  secret_assignment: "const cfg = { password: 'hunter2hunter2' };",
};

for (const [type, input] of Object.entries(POSITIVES)) {
  test(`secret filter: rileva ${type} senza esporre il valore`, () => {
    const r = run(input);
    assert.ok(types(r).includes(type), `attesi ${type}, trovati ${types(r)}`);
    assert.match(r.text, new RegExp(`\\[REDACTED:${type}\\]`));
    const secretPart = {
      private_key: 'MIIEowIBAAKCAQEAfakefakefake',
      anthropic_key: 'api03-AAAA',
      openai_key: 'ab12ab12ab12',
      github_token: 'a1B2a1B2',
      aws_access_key: 'ABCD1234ABCD1234',
      google_api_key: 'Sy-_ab12cd',
      slack_token: '1234567890-abcdefghij',
      stripe_key: '4eC39HqLyjWDarjt',
      huggingface_token: 'abCD12abCD12',
      jwt: 'eyJhbGciOiJIUzI1NiJ9',
      bearer_token: 'abcdefghijklmnopqrstuvwxyz',
      url_credentials: 's3cr3tpass',
      secret_assignment: 'hunter2hunter2',
    }[type];
    assert.ok(!r.text.includes(secretPart), 'il valore non deve restare nel testo');
    assert.ok(!JSON.stringify(r.findings).includes(secretPart), 'i riscontri non devono contenere il valore');
  });
}

test('secret filter: env_secret maschera il valore e mantiene la chiave', () => {
  const r = run('API_TOKEN=abcdef123456\nNAME=pippo');
  assert.equal(r.text, 'API_TOKEN=[REDACTED:env_secret]\nNAME=pippo');
  assert.deepEqual(r.findings, [{ type: 'env_secret', count: 1 }]);
  assert.equal(r.mustConfirm, false);
});

test('secret filter: bearer e url_credentials mantengono contesto', () => {
  assert.match(run('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123').text, /Bearer \[REDACTED:bearer_token\]/);
  assert.equal(run('postgres://admin:s3cr3tpass@db.local/x').text, 'postgres://[REDACTED:url_credentials]@db.local/x');
});

test('secret filter: mustConfirm con private_key, due env_secret o tre riscontri', () => {
  assert.equal(run(POSITIVES.private_key).mustConfirm, true);
  assert.equal(run('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC').mustConfirm, true, 'chiave non terminata');
  assert.equal(run('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC').text, '[REDACTED:private_key]');
  assert.equal(run('A_SECRET=abcdefgh1\nB_PASSWORD=abcdefgh2').mustConfirm, true);
  assert.equal(run('A_SECRET=abcdefgh1').mustConfirm, false);
  assert.equal(run(`${POSITIVES.github_token}\n${POSITIVES.aws_access_key}`).mustConfirm, false);
  assert.equal(run(`${POSITIVES.github_token}\n${POSITIVES.aws_access_key}\n${POSITIVES.slack_token}`).mustConfirm, true);
});

test('secret filter: home_path mascherata (barra, slash, doppio backslash, case) e non forza la conferma', () => {
  const r = run('a C:\\Users\\tester\\Documents\\x b c:/users/tester/proj c C:\\\\Users\\\\tester\\\\y d C:\\Users\\tester2\\keep');
  assert.equal(r.text, 'a %USERPROFILE%\\Documents\\x b %USERPROFILE%/proj c %USERPROFILE%\\\\y d C:\\Users\\tester2\\keep');
  assert.deepEqual(r.findings, [{ type: 'home_path', count: 3 }]);
  assert.equal(r.mustConfirm, false);
  const many = run(Array(6).fill('C:\\Users\\tester\\a').join(' '));
  assert.equal(many.mustConfirm, false);
});

test('secret filter: nessun falso positivo su SHA git, UUID e codice normale', () => {
  const clean = [
    'commit 3f786850e387550fdab836ed7e6dc881de23001b',
    'id 123e4567-e89b-12d3-a456-426614174000',
    'const task-list = document.querySelector("#tasks");',
    'pip install sk-learn',
    'let risk-assessment-framework-document-long = 1',
    'author=John Smith',
    'MAX_TOKENS=4096',
    'PORT=8088',
    'password = getpass.getpass()',
    'const token = process.env.API_TOKEN;',
    'function getToken() { return cache.token; }',
    'API_TOKEN=${API_TOKEN}',
  ];
  for (const text of clean) {
    const r = run(text);
    assert.deepEqual(r.findings, [], `falso positivo su: ${text}`);
    assert.equal(r.text, text);
    assert.equal(r.mustConfirm, false);
  }
});

test('secret filter: input non stringa o vuoto non lancia', () => {
  assert.equal(redactSecrets('').text, '');
  assert.equal(redactSecrets(undefined).text, '');
  assert.equal(redactSecrets(null).mustConfirm, false);
});
