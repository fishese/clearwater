const {test} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {assetPath,isAppUrl} = require('./shell.cjs');
const editor = path.resolve(__dirname, '../editor/dist');
const harness = path.resolve(__dirname, 'generated');
test('only bundled build roots are served', () => {
  assert.equal(assetPath('clearwater://app/',editor,harness),path.join(editor,'index.html'));
  assert.equal(assetPath('clearwater://app/models/shallow.onnx',editor,harness),path.join(editor,'models/shallow.onnx'));
  assert.equal(assetPath('clearwater://app/desktop-feasibility.html',editor,harness),path.join(harness,'desktop-feasibility.html'));
  for (const url of ['file:///outside','https://app/','clearwater://other/','clearwater://app/%2e%2e%2fsecret','clearwater://app/%5c..%5csecret','clearwater://app/%00','clearwater://user@app/','clearwater://app:12/']) assert.equal(assetPath(url,editor,harness),null,url);
});
test('navigation origin rejects remote content and malformed origins', () => {
  assert.equal(isAppUrl('clearwater://app/index.html'),true);
  for (const url of ['javascript:alert(1)','https://app/','clearwater://app.evil/','clearwater://user@app/','clearwater://app:80/']) assert.equal(isAppUrl(url),false,url);
});
