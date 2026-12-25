/** 星光英语屋主题目录（与 game-client/src/core/education/englishTopics.ts 的主题 id 与标题一致）。 */
export interface EnglishTopicInfo {
  id: string;
  title: string;
}

export const ENGLISH_TOPICS: readonly EnglishTopicInfo[] = [
  { id: 'food', title: '甜品点餐' },
  { id: 'body', title: '五官认读' },
  { id: 'animals', title: '动物朋友' },
  { id: 'colors', title: '五颜六色' },
  { id: 'clothes', title: '我的衣物' },
  { id: 'furniture', title: '家里家具' },
  { id: 'garden', title: '花园植物' },
  { id: 'manners', title: '礼貌对话' },
  { id: 'fruit', title: '水果篮' },
  { id: 'kitchen', title: '厨房工具' },
  { id: 'petActions', title: '照顾小伙伴' },
  { id: 'position', title: '球在哪里' },
  { id: 'weather', title: '小镇天气' },
  { id: 'quantity', title: '数星星' },
];

export function englishTopic(id: string): EnglishTopicInfo | undefined {
  return ENGLISH_TOPICS.find((topic) => topic.id === id);
}
