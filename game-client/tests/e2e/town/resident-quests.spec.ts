import { scaledTimeout } from '../../../../tools/playwright/shared-config';
import { testWithClock } from '../clock/fixture';
import { completeFirstWalk } from './residentQuestHelpers';

const test = testWithClock('10:30');

test('居民故事：手机接取不移动，亲自观察喷泉，重登后当面告诉镇长 @town', async ({ page }, info) => {
  test.setTimeout(scaledTimeout('TEST_TOTAL', 150_000));
  await completeFirstWalk(page, info);
});
