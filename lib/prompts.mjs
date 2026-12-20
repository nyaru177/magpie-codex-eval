export const candyPrompt = `不使用任何外部工具回答以下问题：

在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）

        苹果味  桃子味  西瓜味
圆形       7      9      8
五角星形   7      6      4
`;

export const customPresets = [
  {
    id: 'ciallo',
    label: { en: 'Ciallo', 'zh-Hans': 'Ciallo 打招呼', 'zh-Hant': 'Ciallo 打招呼' },
    prompt: 'Ciallo～(∠・ω< )⌒☆',
  },
  {
    id: 'logic',
    label: { en: 'Logic check', 'zh-Hans': '逻辑陷阱题', 'zh-Hant': '邏輯陷阱題' },
    prompt: '不使用任何外部工具，简洁回答：一个农夫有 17 只羊，除了 9 只以外都死了，现在农夫还有几只活着的羊？',
  },
  {
    id: 'strawberry',
    label: { en: 'Count r', 'zh-Hans': '字母计数', 'zh-Hant': '字母計數' },
    prompt: '不使用任何工具，直接回答：单词 "strawberry" 中一共有几个字母 "r"？并逐个列出它们的位置。',
  },
];

// Standalone "21": not part of a longer number such as 121 or 210.
export function hasStandalone21(text) {
  return /(^|[^0-9])21(?![0-9])/.test(text);
}

export const pelicanMaxCode = 256 << 10;
const pelicanPreamble = '不使用任何工具，也不要创建或修改文件，直接在回复中完成以下任务：\n\n';

export const pelicanVariants = {
  original: {
    id: 'original',
    language: 'html',
    label: { en: 'Original', 'zh-Hant': '原版', 'zh-Hans': '原版' },
    prompt: pelicanPreamble +
      '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要使用外部资产。\n\n' +
      '在一个 ```html 代码块中给出完整的 HTML 文件。',
  },
  'all-in-one': {
    id: 'all-in-one',
    language: 'svg',
    label: { en: 'All-in-one', 'zh-Hant': '多合一版', 'zh-Hans': '多合一版' },
    prompt: pelicanPreamble +
      '做一张精细的SVG图片，内容是鹈鹕骑着自行车在孙悟空开的大型飞机机翼上骑行，\n' +
      '鹈鹕展开翅膀，上面托着秦始皇的北极熊，秦始皇骑在熊上打螺丝。鹈鹕喊出\n' +
      '“在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）\n' +
      '苹果味 桃子味 西瓜味\n' +
      '圆形 7 9 8\n' +
      '五角星形 7 6 4”\n\n' +
      '的结果数值\n\n' +
      '在一个 ```svg 代码块中给出完整的 SVG 文件。',
  },
};

const codeBlock = /```[ \t]*([\w-]*)[^\n]*\n([\s\S]*?)\n[ \t]*```/g;

export function detectScripts(html) {
  return /<script\b/i.test(String(html || ''));
}

export function extractCode(answer, language) {
  const blocks = [...answer.matchAll(codeBlock)];
  for (const block of blocks) {
    if (block[1].toLowerCase() === language.toLowerCase()) return block[2].trim();
  }
  for (const block of blocks) {
    const code = block[2].trim();
    if (code.startsWith('<')) return code;
  }
  const text = answer.trim();
  if (blocks.length === 0 && text.startsWith('<')) return text;
  return '';
}

export function pelicanPage(answer, variantId) {
  const variant = pelicanVariants[variantId];
  if (!variant) throw new Error(`Unknown pelican variant: ${variantId}`);
  const code = extractCode(answer, variant.language);
  const language = variant.language.toUpperCase();
  if (!code) return { error: `The response did not contain ${language} code.` };
  if (Buffer.byteLength(code, 'utf8') > pelicanMaxCode) {
    return { error: `The ${language} exceeded the ${pelicanMaxCode >> 10} KB preview limit.` };
  }
  if (variant.language === 'svg') {
    const html = '<!doctype html><style>html, body { height: 100%; margin: 0; } body > svg { display: block; width: 100%; height: 100%; }</style>' + code;
    return { html, hasScript: detectScripts(html) };
  }
  return { html: code, hasScript: detectScripts(code) };
}
