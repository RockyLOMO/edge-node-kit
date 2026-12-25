import type { Locator } from '@playwright/test';
import { expect } from '../helpers';
import { scaledTimeout } from '../../../../tools/playwright/shared-config';

/** 鞋柜只有一个鞋袜目录。衣柜切分类后和鞋柜共用同一套分页、选中及二级动作。 */
export async function pickCompactPanelItem(panel: Locator, tab: string, itemId: string, action: RegExp): Promise<void> {
  if (await panel.getAttribute('data-target-id') === 'builtin:entryway_shoe_cabinet') {
    expect(tab).toBe('shoes');
    await expect(panel.locator('.oam-head')).toContainText('Footwear');
    await expect(panel.locator('[data-oam-tab]')).toHaveCount(0);
  } else {
    const tabBtn = panel.locator(`[data-oam-tab="${tab}"]`);
    await tabBtn.click();
    await expect(tabBtn).toHaveAttribute('aria-selected', 'true');
  }

  // 穿脱后当前物品仍可能被选中，重复点击会收起子菜单。
  const submenu = panel.locator(`[data-oam-item-submenu="${itemId}"]`);
  if (!(await submenu.isVisible())) {
    const item = panel.locator(`[data-bw-item="${itemId}"]`);
    const pager = panel.locator('[data-oam-item-page]');
    for (const direction of ['prev', 'next']) {
      const turn = panel.locator(`[data-oam-item-${direction}="true"]`);
      while (!(await item.count()) && await turn.isVisible() && await turn.isEnabled()) {
        const before = await pager.getAttribute('data-oam-item-page');
        await turn.click();
        await expect(pager).not.toHaveAttribute('data-oam-item-page', before!);
      }
    }
    await expect(item, `面板 ${tab} 页找不到物品 ${itemId}`).toBeVisible();
    await item.click();
  }
  await expect(submenu).toBeVisible({ timeout: scaledTimeout('UI_READY', 8_000) });
  await submenu.locator('button', { hasText: action }).click();
}
