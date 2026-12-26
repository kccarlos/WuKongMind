// biome-ignore-all lint/correctness/noUndeclaredVariables: STORES, TEA and dish come from SGLive's menus.js, loaded before this file.
// A tea shop whose categories sound alike: 鲜奶茶, 珍珠奶茶, 奶盖茶. The word that tells a drink apart (茉莉, 黑糖, ...) is in no other
// category, so a sentence about the menu shows which category was read.
STORES.huaixia = {
  language: 'zh',
  name: '槐下茶铺',
  line: '4.8 ★ · 约 25 分钟 · 配送费 ¥3 · ¥15 起送',
  address: '公司，滨江大道 800 号 3 层',
  fee: 3,
  tips: [0, 2, 5, 10],
  about: '茶叶现泡，每杯现做。',
  hours: [
    ['周一至周五', '09:30 – 21:30'],
    ['周六、周日', '10:00 – 22:00']
  ],
  sections: [
    [
      '鲜奶茶',
      [
        dish('jasmine-fresh', '茉莉鲜奶茶', 16, '茉莉茶底、鲜牛奶', 'drink', '#dfe2b4', TEA),
        dish('osmanthus-fresh', '桂花乌龙鲜奶茶', 17, '乌龙茶底、鲜牛奶', 'drink', '#c9a06a', TEA),
        dish('genmai-fresh', '玄米鲜奶茶', 16, '玄米茶底、鲜牛奶', 'drink', '#d8c79a', TEA),
        dish('earl-grey-fresh', '伯爵鲜奶茶', 18, '伯爵茶底、鲜牛奶', 'drink', '#b98560', TEA)
      ]
    ],
    [
      '珍珠奶茶',
      [
        dish('brown-sugar-pearl', '黑糖珍珠奶茶', 18, '黑糖熬煮的珍珠', 'drink', '#7a4a2c', TEA),
        dish('caramel-pearl', '焦糖珍珠奶茶', 17, '焦糖、锡兰茶底', 'drink', '#a5652f', TEA),
        dish('taro-pearl', '芋泥珍珠奶茶', 19, '手捣芋泥', 'drink', '#a68bc0', TEA),
        dish('matcha-pearl', '抹茶珍珠奶茶', 19, '现打抹茶', 'drink', '#8fae5a', TEA)
      ]
    ],
    [
      '水果茶',
      [
        dish('grape-fruit', '葡萄果茶', 19, '葡萄果肉、绿茶', 'drink', '#8d6bb0', TEA),
        dish('passion-fruit', '百香果茶', 16, '百香果、绿茶', 'drink', '#e7b93a', TEA),
        dish('peach-fruit', '白桃果茶', 18, '白桃果肉、绿茶', 'drink', '#f3b7a8', TEA)
      ]
    ],
    [
      '奶盖茶',
      [
        dish('sea-salt-cap', '海盐奶盖茶', 18, '海盐奶盖、绿茶', 'drink', '#a9d2c6', TEA),
        dish('cheese-cap', '芝士奶盖茶', 19, '芝士奶盖、红茶', 'drink', '#e9bd4f', TEA),
        dish('cocoa-cap', '可可奶盖茶', 19, '可可粉、奶盖、红茶', 'drink', '#8a5a3c', TEA)
      ]
    ]
  ]
};
