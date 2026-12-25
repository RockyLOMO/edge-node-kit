import {test} from 'node:test';
import assert from 'node:assert/strict';
import Reporter,{progressReader} from '../testagent/progress.mjs';

test('progress comes from selected files, remains bounded, and retries do not double count',()=>{
  const f='one.spec.ts',read=progressReader(['game-client/tests/e2e/'+f]),report=new Reporter();
  const sample={id:'a',expectedStatus:'passed',location:{file:f}};
  report.publish=()=>{};
  report.onBegin({}, {allTests:()=>[sample]});
  report.onTestBegin(sample);report.onTestEnd(sample,{status:'failed'});
  report.onTestBegin(sample);report.onTestEnd(sample,{status:'passed'});
  assert.deepEqual(report.counts,{total:1,passed:1,failed:0,skipped:0,current:f});
  assert.equal(read('\n@@testhub-ca'),undefined);
  assert.deepEqual(read('se@@'+JSON.stringify(report.counts)+'\n'),report.counts);
  for(const item of [{current:'secret'},{total:0},{failed:1},{passed:-1}]){
    assert.equal(read('@@testhub-case@@'+JSON.stringify({...report.counts,...item})+'\n'),undefined);
  }
});
