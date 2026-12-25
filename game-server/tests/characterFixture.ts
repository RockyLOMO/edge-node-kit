import type { CreateCharacterRequest } from '../../shared/save/playProtocol.ts';

/** 常规建角测试只提供公开请求字段，钱包、库存和权限由服务端初始化。 */
export const createBody = (characterId: string, nickname = '小莓'): CreateCharacterRequest => ({
  characterId,
  nickname,
  appearance: { skin: 'peach', eyes: 'violet' },
  pet: { kind: 'cat', name: '布丁' },
});
