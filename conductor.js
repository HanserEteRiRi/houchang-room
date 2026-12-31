// 群聊调度器。文字只由 GPT 生成。
// 每次 step 最多让一位角色说 0~5 条；云端模式每步至多请求一次，失败时不发言，不换人、不重试。
// tuning 是使用者对个别角色的口吻偏好：只影响选人、条数和挑哪句，从不改写或截断句子。
import { cleanTunes } from './ui-tuning.js';

const MAX_LINES = 5;
const SCAN = 60;                 // 只分析最近这些消息
const FRESH_MS = 10 * 60_000;    // 超过这个时间的话头视为过期
const CLUSTER_MS = 3 * 60_000;   // 连续几句算作同一次发言

// 各类云端故障后的冷却时间
const COOLDOWN = {
  OFFLINE: 15_000, BUSY: 10_000, TIMEOUT: 30_000, UPSTREAM: 30_000,
  INVALID: 300_000, QUOTA: 1_800_000, AUTH: Infinity,
};
const STICKY = new Set(['QUOTA', 'AUTH']); // 手动发言也不绕过的故障

const SHOW = '演出|演唱会|音乐节|音乐会|音乐剧|话剧|脱口秀|livehouse|live|现场';
// 约人看演出：得像在发出邀请，单纯提到演出、问看没看过都不算
const SHOW_INVITE = new RegExp('^(?!.*(?:什么|哪|多少|怎么|了吗|[看听去]过|好看吗|好听吗)).*(?:'
  + '(?:(?:有(?:没有)?人|谁|大家|你们|咱们)[^，。！!?？]{0,6}?(?:想|要|能|约|去(?!了))|一起|陪我|[和跟]我|约(?!了))'
  + `[^。！!?？]{0,12}(?:${SHOW})[^。！!?？]{0,6}(?:[吗嘛么不吧][~～。！!]*$|[?？])`
  + `|(?:有没有人|要不要|想不想|去不去)[^。！!?？]{0,12}(?:${SHOW})`
  + `|(?:${SHOW})[^。！!?？]{0,8}(?:有人(?:一起|约|去)|约吗|约不约|一起(?:去)?(?:吗|吧|不)))`, 'i');

// 话题识别表：顺序即优先级，一句话可命中多类。
const RULES = [
  ['真人', /(你们?|群里(的)?(人)?|大家|在座)(到底|究竟|真的|都)?(是不是|是|算是)(个)?(真人|活人|机器人|ai|人工智能|bot|程序)(?![画做写生])|^(是)?(真人|活人|机器人|ai|bot)(吗|么|嘛)[?？]*$|是不是(真人|活人|机器人|ai)(?![画做写生])/i],
  ['纠正', /(记|说|搞|看|打|写)错了|纠正一下|更正一下|订正|不是[^，。,]{1,10}[，,]\s*(而)?是/],
  ['生日', /生日|生快/],
  ['晚安', /晚安|(去|先|要|该)睡(了|啦|咯|觉)|^睡了[啦哦~！!。]*$|碎觉/],
  ['告辞', /拜拜|再见(?!面)|(我|先)(走|撤|溜)(了|啦|咯)|(我|先)下了(?![雨雪单])|^(下了|撤了|溜了|走了|886?)[啦哦~！!。]*$|回头见|明天见|告辞/],
  ['笑', /哈{2,}|(?<![a-z/.])w{3,}(?![a-z.])|笑(死|哭|喷|不活|晕)|好好笑|太好笑|绷不住|乐死|^草+[！!]*$|^233+|hhh+/i],
  ['报错', /报错|(?<![a-z])bug(?![a-z])|闪退|(程序|软件|游戏|系统|页面|服务器|电脑)(又)?(崩|挂)|跑不起来|编译不过|(?<![a-z])(error|exception)(?![a-z])/i],
  ['故障', /(耳机|音箱|音响|麦克风|手机|平板|键盘|鼠标|屏幕|充电器|网络?|wifi|蓝牙)[^，。！!?？]{0,6}(没声|没反应|坏了|黑屏|断了|连不上|充不进|失灵|不亮|卡住)/i],
  ['难过', /(?<!不)难过|伤心|难受|想哭|(?<![笑吃美香甜萌帅爽])哭了|(?<![a-z])emo(?![a-z])|心情(很|好|太)?(差|不好|糟)|崩溃|委屈|烦死|好烦|郁闷|心累|去世|过世|离世|葬礼|失业|被裁|分手|离婚|抑郁|焦虑|霸凌|被骗/i],
  ['生病', /感冒|发烧(?!友)|发热了|生病|头疼|头痛|胃疼|胃痛|肚子疼|嗓子(疼|痛|哑)|咳嗽|医院|挂号|过敏|住院|手术/],
  ['落选', /落选|(没|未)(有)?(抽)?中(?![午文国间途])|全(落|灭|凉)|落了(?![雨叶])|又落|(抽选|票|抽)凉了|陪跑/],
  ['中票', /抽中|中票|中了(?![毒暑计招])|当选|中奖|全中/],
  ['歪', /歪(了|卡)(?!楼)|又歪/],
  ['出', /出货|出金|单抽出|十连出|抽到了|出了[!！]+|^出了啦?$|终于出了/],
  ['等结果', /等结果|开奖|当落|抽选结果|放榜|出分|等(通知|放票|开票)|(还没|什么时候)出结果/],
  ['末班', /末班|最后一班|赶不上(地铁|车)/],
  ['晚点', /延误|误点|(车|机|铁|班).{0,8}晚点|晚点了/],
  ['熬夜', /熬夜|通宵|还没睡|还不睡|睡不着|失眠|修仙|早点睡/],
  ['作罢', /(?<![打计清])算了(?!一|下|半天|算|很久)|不去了|放弃了|当我没说|没事了|不买了|不玩了/],
  ['谢', /谢谢|感谢|多谢|谢啦|(?<![a-z])(thx|thanks|3q)(?![a-z])/i],
  ['早', /^(大家)?早(啊|呀|呐|哦|哈)?[~！!。，, ]*($|大家)|早安|早上好/],
  ['成了', /(终于|总算|可算)(搞定|成功|做完|弄好|过了|写完|跑通|成了)|搞定了|成功了|上岸|通过了|做完了|写完了|跑通了|解决了|^成了/],
  ['约演出', SHOW_INVITE],
  ['连番', /连番|連番|拼场|一起(去|看)(live|现场|演唱会)/i],
  ['票价', /票价|票.{0,6}(多少钱|好贵|太贵|涨价)|多少钱.{0,4}票/],
  ['座位', /座位|座次|(第|几)[\d一二三四五六七八九十]*排(?!位)|前排|后排|山顶|内场|看台|连座/],
  ['票', /(?<![投支发钞车邮股彩选])票(?!房)/],
  ['偷吃', /^(?=.*(我|最后|冰箱)).*谁[^，。！!?？]{0,8}?(吃|喝)(了|掉|完|光)/],
  ['约饭', /约饭|约个饭|一起去?(吃|喝)(?!过|了|的|完)|聚餐|请(你们?|大家)(吃|喝)|干饭去|(有人|谁)(想|要|今晚|晚上|中午|周末)*(和我|跟我|陪我|去)[^，。！!?？]{0,6}(吃|喝)(?!过|了|醋|亏)/],
  ['约玩', /^(?!.*(什么|哪|多少|怎么|了吗|过|上班|上课|开会|知道)).*((有(没有)?人(想|要|能|愿意|周末|今晚|明天|晚上)*(一起|陪我|[和跟]我|去)|谁(想|要|能|愿意|周末|今晚|明天|晚上)*(一起|陪我|[和跟]我))[^。！!?？]{0,12}([吗嘛么不吧][~～。！!]*$|[?？])|有没有人(想|要)?(一起|陪我|[和跟]我))/],
  ['吃什么', /吃什么|吃啥|吃点(什么|啥)|喝什么|喝啥|点什么外卖/],
  ['求歌', /(推荐|安利|求)(一)?(首|点|几首)?[^，。]{0,4}歌|听什么|有什么(好听|歌)|歌单/],
  ['二选一', /选哪个|哪个(更)?好|二选一|[^\s，,。！!?？](?<![我但可]|最近|果然|结果|最后|想想)还是(?!没|不|很|那么|这么|那样|这样|老样|在|会|得|算|想|有点|决定)[^\s，,。！!?？]{1,10}[?？呢啊]*$/],
  ['求助', /求助|帮(帮|个忙|我看看|我一下)|救命|有(没有)?人(会|懂|知道)|怎么(办|弄|搞)|请教|求教/],
  ['赶工', /赶工|赶稿|(?<![a-z])(ddl|deadline)(?![a-z])|死线|截止|加班|肝不完|来不及(做|写|交)|论文|作业/i],
  ['下班', /(?<!没|不能|没法)下班|放学|收工/],
  ['上班', /(没|不能|没法)下班|上班|打工|搬砖|开会|上课|上学|早八|调休|工位/],
  ['饿', /(?<![不没])饿(?!了么)/],
  ['吃到', /(吃|喝)(到|上)了|好吃(哭|爆|！|!)|太好吃|好好吃/],
  ['累困', /(?<![不没])(累(了|死|啊|瘫)|困(了|死|啊|炸))|(?<![不没])(好|太|很|真)(累|困(?!难|扰))|犯困|想睡|没精神|^(累|困)$/],
  ['路上', /在路上|路上了|出发了|地铁上|车上|堵车|赶路|到站|高铁|飞机上|打车|通勤/],
  ['邦', /邦邦|邦多利|bang\s?dream|(打|玩|推|看|听)邦|邦(游|厨|活|的(歌|活动|live))/i],
  ['莲', /莲之空|蓮ノ空|莲空|莲团|(看|推|追|听)莲(?![花藕子蓬])|莲的(歌|活动|live|角色)/i],
  ['声优', /声优|声優|中之人|配音|(?<![a-z])cv(?![a-z])/i],
  ['偶像', /偶像|爱豆|本命|应援|追星|我推(?!荐)|单推|推し/],
  ['现场', /现场|(?<![a-z])(live|call)(?![a-z])|演出|音乐节|演唱会|巡演|舞台|返场|安可/i],
  ['歌', /歌|(?<![弯扭心])曲(?![折解线奇])|专辑|旋律|(?<![a-z])bgm(?![a-z])/i],
  ['AI', /(?<![a-z])(ai|gpt|llm)(?![a-z])|人工智能|大模型/i],
  ['游戏', /游戏|手游|抽卡|卡池|上分|排位|开黑|打歌|段位|通关|副本|吃鸡|(?<![a-z])(steam|switch)(?![a-z])/i],
  ['买', /买(?!单|账|通)|下单|剁手|周边|谷子|钱包|快递|入手/],
  ['天气', /天气|下(大|小|了)?(雨|雪)|好热|太热|热死|好冷|太冷|冷死|降温|升温|台风|雾霾|大风|太晒/],
  ['吃', /吃(?!瓜|惊|亏|力|醋|土|不消|鸡|苦|灰|透|紧)|喝(?!彩)|奶茶|咖啡|火锅|烧烤|外卖|夜宵|宵夜|早饭|午饭|晚饭|蛋糕|拉面|寿司|炸鸡|披萨|汉堡|麻辣烫|米线|螺蛳粉|饺子|好香/],
  ['图', /看图|这图|那图|照片|图片|截图|表情包/],
  ['拆台', /我(超(?!市)|最(?!近|后|初|怕)|绝对|从不|肯定|必(?!须|要))|稳了|必中|这次一定|轻轻松松|不是我吹/],
  ['离谱', /离谱|逆天|什么鬼|绝了|无语|难绷|震惊|啊[?？]|^蛤|[?？]{2,}|^[?？]+$|不是吧|裂开/],
  ['要不要', /要不要|([要去来冲买看吃玩听打好行])不\1|一起.{0,6}(吗|么|不)[?？]?$/],
  ['数目', /多少(?!有点|有些|都|也)|(?<![好这那前过十没])几(个|张|首|场|次|点|天|人|岁|块|抽|发)/],
  ['应声', /^(在吗|在不在|在么|有人吗|有人不|人呢|喂+|hello|hi|嗨|哈喽|你好|大家好)[?？~！!啊呀。]*$/i],
  ['问', /[?？]|[吗么呢][~。！!]*$|(?<!不)怎么(?!都|也)|为什么|为啥|谁(?!都|也|让)|哪(?!怕|都)|(?<!没)什么(?!都|也|的)|咋/],
];

// ───── 不带问号的口语短问 ─────
// 下面几条规则与 host/meter.py 保持一致，改动时两边一起改。
const ASKED = '(?:啥时候?|什么时候|几时|哪天|几点钟?|几号|几月几[号日]|第几[名位]|几位|几个人|多少(?:人|位))';
const STOP = '\\s，。,.!！?？';
// 带着疑问词、其实是在陈述的说法，判问前先挖掉
const STATED = new RegExp([
  '(?:好|这|那|头|近|过|没|十|百|某|另|(?<![之以然今])[前后])几[位个号天点次场张人]',
  '(?:就|才|只|只有|也就)(?:来了|有|剩下?)?几[位个]|才几[点号]|没有?多少',
  '都(?:几点|啥时候|什么时候)了',
  `${ASKED}[^${STOP}都也吗]{0,4}(?:都|也)(?:行|可以|好|成|没|不|能|得|随便|有空|ok)`,
  `(?:(?:不知道|不清楚|不确定|不晓得|没说|没定|忘了|记不[得清住]|鬼知道|随便|无论|不管)[^${STOP}]{0,4}?`
    + `|等到?(?=啥时|什么时候|哪天))${ASKED}(?![^${STOP}]*来着)[^${STOP}吗]*`,
  `${ASKED}[^${STOP}]{0,4}再(?:说|约|看|定)`,
].join('|'), 'g');
// 疑问词落在分句末尾（可带一个常见动词和语气词），不带问号也算在问
const SPOKEN = new RegExp(`${ASKED}(?:能|可以|会|要)?(?:开(?:票|场|演|始|赛|门|打|抢|售|放)?|结束|出(?:结果|来|发|票)?|到|来|去|回来?|走`
  + '|放(?:票|假)|发(?:售|货|布)|比赛|打|演|播|上(?:线|映|场)|见|有空|集合|截止|参加)?(?:的|来着)?[啊呀呢哇了嘛哦诶欸]*'
  + '(?=$|[\\s，。,.!！~～…;；、])');
const MARKED = /[?？]|吗|呢\s*$/;
const HAS_ASKED = new RegExp(ASKED);
const withoutStated = (text) => text.replace(STATED, ' ');
// 打听时间、数目或名次等信息时，只用有根据的回答
function asksFact(text) {
  const plain = withoutStated(text);
  return SPOKEN.test(plain) || (MARKED.test(plain) && HAS_ASKED.test(plain));
}
const WEAK = new Set(['泛', '问', '笑', '离谱', '图']);
// 一次性的反应类话题：不会延续成“当前话题”
const MOMENT = new Set(['应声', '真人', '纠正', '拆台', '晚安', '告辞', '作罢', '谢', '早', '笑', '离谱', '二选一', '要不要', '数目', '问', '泛', '开场', '图']);
// 同一话头最多几个人接
const CAP = { 真人: 1, 纠正: 1, 应声: 1, 谢: 1, 作罢: 2, 告辞: 2, 难过: 2, 生病: 2, 生日: 4, 中票: 4 };
const FESTIVE = new Set(['生日', '中票', '早', '晚安']);
const INVITES = ['约演出', '约饭', '约玩'];
const EAGER = new Set(['问', '求助', '二选一', '要不要', '数目', '应声', '纠正', '生日', '故障', ...INVITES]);
// 相近话题，用于缓慢转场
const NEARBY = [
  ['吃什么', '约饭', '饿', '吃到', '吃', '偷吃', '天气'],
  ['求歌', '歌', '现场', '偶像', '邦', '莲', '声优'],
  ['票', '票价', '座位', '连番', '等结果', '落选', '中票', '现场', '约演出'],
  ['游戏', '出', '歪'],
  ['上班', '下班', '赶工', '累困', '熬夜', '路上', '末班', '晚点'],
  ['AI', '报错', '故障', '求助'],
  ['买', '偶像', '天气'],
];
// 只有贴图说明与语境吻合才使用
const STICKER_HINT = {
  笑: /笑|哈|乐/, 中票: /庆|好耶|开心|赞|恭喜|撒花/, 成了: /庆|好耶|开心|赞|撒花/, 出: /庆|好耶|开心|撒花/,
  晚安: /睡|晚安/, 早: /早/, 离谱: /问号|疑|懵|惊|无语/, 累困: /困|累|瘫/, 吃: /吃|饭|馋/, 饿: /饿|馋|吃/,
  谢: /谢/, 生日: /生日|蛋糕|庆/, 应声: /点头|收到|在/,
};

const CRISIS = /不想活|想去死|自杀(?!式)|轻生|结束(自己的)?生命|活不下去|活着(真)?没(什么)?意思|自残|伤害自己/;
const SERIOUS = /去世|过世|离世|葬礼|重病|(?<![懒尬男症])癌|住院|车祸|地震|失业|被裁|分手|离婚|抑郁|霸凌|被打|被骗/;
const RUMOR = /听说|新闻|官宣|爆料|真的假的/;
const FOLLOW = /^(那|所以|然后|为什么|为啥|怎么说|具体|还有|比如|真的|你)|呢[?？]?$/;
// 自己没有新话题、明显接着上一条说的短句，才沿用正在聊的话题
const TIED = /^(那|所以|然后|为什么|为啥|怎么说|具体|还有|比如|真的|我也|也想|带我|算我|加我|同去|走起|好啊|行啊|可以)|呢[?？]?$/;
const WHY = /^(为什么|为啥|怎么说|具体)/;
// ───── 追问与要求解释 ─────
// 整句都在催对方把话说明白，本身没有新内容。先去掉空白和标点再比对
const NUDGE = new RegExp('^(?:(?:那|所以|喂|诶|欸|哎|不是|倒是|你|快|再|给我|能不能|能|可以|麻烦|请|到底|先|就)*(?:' + [
  '(?:说|讲)(?:说|讲|话|句话|下去|清楚|明白|完|具体|详细)?(?:一?点|一?些)?',
  '解释(?:解释|清楚)?', '(?:展开|详细|具体|仔细)(?:说说|讲讲|聊聊|说|讲|一?点)?', '细说',
  '我?(?:还是|完全|真的?|有点|也|又)*(?:没|不)(?:太|大|怎么|看|听|搞|弄)*(?:懂|明白|理解)了?',
  '(?:这话|这句|这|那)?是?(?:什么|啥|几个)意思', '所以', '然后', '后来', '(?:接着|继续)(?:说|讲)?',
  '为什么', '为啥', '怎么说', '比如说?', '举个例子', '怎么(?:又|还)?不(?:说话|吭声|回)(?:了|我)?', '不说话',
  '回(?:我|话|答|复)我?', '理我', '别装死',
].join('|') + ')(?:一下|下|呢|啊|呀|嘛|吗|吧|呗|啦|哦|喂|你|哈|好吗|行吗|谢谢)*){1,3}$');
const NUDGE_MAX = 16;
const HUH = /^(?:啥|什么|嗯+|啊+|哈|蛤|诶|哦)?[\s\p{P}~～]*[?？][\s\p{P}~～]*$/u;
// 单独看是在问有没有人，跟在点名后面才算催
const PING = /^(?:在吗|在不在|在不|在么|人呢)(?:啊|呀)?$/;
// 句子里明确要求解释，允许带上别的内容
const CLARIFY = /(?<!没)(?:什么|啥|几个|哪个)意思|(?<!不用|别)解释|[没不](?:太|大|怎么)?(?:看|听|搞|弄)?(?:懂(?!事)|明白|理解)|展开(?:说|讲|聊)|细说|(?:说|讲)得?(?:清楚|明白|具体|详细)|(?:详细|具体)(?:说|讲|点)|指的?是?(?:什么|啥|谁|哪)|怎么回事/;
const QUOTE_MAX = 80; // 被引文字的码点上限，与 box.js 一致

function isNudge(text) {
  if (HUH.test(text) || /^(?:啥|什么|说啥|你说啥|你说什么)[啊呀]?$/u.test(text.trim())) return true;
  const bare = text.replace(/[\s\p{P}~～]/gu, '');
  return bare.length <= NUDGE_MAX && NUDGE.test(bare);
}
const isPing = (text) => PING.test(text.replace(/[\s\p{P}~～]/gu, ''));

// ───── 纯函数工具 ─────

const norm = (s) => String(s ?? '').toLowerCase().replace(/[\s\p{P}]/gu, '') || String(s ?? '').trim();

// 按 UTF-16 长度截断，且不切开代理对
function clip(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

function classify(text) {
  const plain = withoutStated(text);
  const found = RULES.filter(([name, re]) => re.test(name === '问' ? plain : text)).map(([name]) => name);
  if (!found.includes('问') && SPOKEN.test(plain)) found.push('问');
  return found.length ? found : ['泛'];
}

function silent(reason = '', remaining) {
  const out = { p: 0, lines: [], source: 'silent', reason };
  if (Number.isFinite(remaining)) out.remaining = remaining;
  return out;
}

// 同一批人类发言合并成主次话题：以最新一句为主，短促的附和不抢走前面的话头
function mergeCats(entries) {
  const latest = entries[entries.length - 1];
  let main = latest.cats.find((c) => !WEAK.has(c));
  const carried = !main && latest.text.length <= 8;
  if (carried) {
    for (let i = entries.length - 2; i >= 0 && !main; i--) main = entries[i].cats.find((c) => !WEAK.has(c));
  }
  main ??= latest.cats[0];
  // 最新一句自成话题时，不再翻出前几句的旧话题来答
  const second = [...latest.cats, ...(carried ? entries.flatMap((e) => e.cats) : [])].find((c) => c !== main && c !== '泛');
  return second ? [main, second] : [main];
}

const related = (a, b) => NEARBY.some((group) => group.includes(a) && group.includes(b));

function bounded(collection, max = 200) {
  while (collection.size > max) collection.delete(collection.keys().next().value);
}

// 昵称不出本机：外发前把称呼换成成员编号，回来的编号再换回昵称
function createDisguise(names, data) {
  const codes = new Map();
  const add = (name, code) => {
    const key = String(name).toLowerCase();
    if (key.trim() && !codes.has(key)) codes.set(key, code);
  };
  for (const { name, pid } of names) add(name, `成员${pid}`);
  for (const entry of data.directory ?? []) {
    if (entry?.name) add(entry.name, entry.pid > 0 ? `成员${entry.pid}` : '群友');
  }
  if (!codes.size) return { hide: (text) => text, show: (text) => text };

  const keys = [...codes.keys()].sort((a, b) => b.length - a.length);
  const escape = (key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 不带 @ 时只认两个字以上的称呼，英文名还要求是完整单词
  const bare = keys.filter((key) => key.length >= 2).map((key) => (
    `${/^[a-z0-9]/.test(key) ? '(?<![a-z0-9])' : ''}${escape(key)}${/[a-z0-9]$/.test(key) ? '(?![a-z0-9])' : ''}`));
  const rule = new RegExp([`[@＠](?:${keys.map(escape).join('|')})`, ...bare].join('|'), 'gi');

  return {
    hide: (text) => text.replace(rule, (hit) => {
      const key = hit.toLowerCase();
      if (codes.has(key)) return codes.get(key);
      const code = codes.get(key.slice(1));
      return code ? `@${code}` : '群友';
    }),
    show: (text) => text.replace(/成员\s?(\d{1,4})(?!\d)/g, (raw, pid) => (
      data.people?.[pid]?.name ?? names.find((n) => n.pid === Number(pid))?.name ?? raw)),
  };
}

export function createConductor(box, random = Math.random) {
  const data = box?.data ?? {};
  const roles = new Map((data.roles ?? []).filter((r) => Number.isInteger(r?.pid)).map((r) => [r.pid, r]));
  const stickers = data.stickers ?? [];
  const seeds = (data.seeds ?? []).filter((s) => typeof s === 'string' && s.trim()).map((s) => clip(s.trim(), 140));
  const seedNorms = new Set(seeds.map(norm));

  // 称呼索引，长名优先，避免前缀误配
  const names = [];
  for (const [pid, person] of Object.entries(data.people ?? {})) {
    if (person?.name) names.push({ name: person.name, pid: Number(pid) });
  }
  for (const role of roles.values()) {
    for (const name of [role.name, ...(role.aliases ?? [])]) if (name) names.push({ name, pid: role.pid });
  }
  names.sort((a, b) => b.name.length - a.name.length);
  const disguise = createDisguise(names, data);

  const state = {
    tunes: new Map(),      // pid -> 本步生效的口吻偏好
    usedSeeds: new Set(),
    openers: new Map(),    // 开场白 -> 话题
    context: new Map(),    // 语境指纹 -> 云端请求结果（防重复消耗）
    declined: new Set(),   // 已经选择沉默的点名
    quiet: { fp: '', n: 0 },
    cloud: { until: 0, code: '', fails: 0 },
    flight: null,
  };
  const tuned = (pid, code) => state.tunes.get(pid)?.includes(code) ?? false;

  // ───── 文本理解 ─────

  function mentionsOf(message) {
    const text = String(message.x ?? '').toLowerCase();
    const strong = new Set();
    const weak = new Set();
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '@' && text[i] !== '＠') continue;
      const hit = names.find((n) => text.startsWith(n.name.toLowerCase(), i + 1));
      if (hit) names.filter((n) => n.name === hit.name).forEach((n) => strong.add(n.pid));
    }
    if (message.human) {
      for (const { name, pid } of names) {
        if (name.length < 2 || strong.has(pid) || !text.includes(name.toLowerCase())) continue;
        const rest = text.slice(name.length);
        if (text.startsWith(name.toLowerCase()) && /^($|人呢|人在哪|在不在|在么|[\s，,：:!！?？~]|呢|在吗|在不|你)/.test(rest)) strong.add(pid);
        else weak.add(pid);
      }
    }
    return { strong, weak, all: /[@＠](全体|所有人|大家|all)/i.test(text) };
  }

  // 真人消息附带的引用；对不上人或空白的当作没有
  function quoteOf({ human, q }) {
    const known = q?.p === 0 || roles.has(q?.p);
    return human && known && typeof q.x === 'string' && q.x.trim() ? { p: q.p, x: q.x } : null;
  }

  // 去掉点名和称呼后再识别话题，避免名字里的字造成误判
  function strip(raw) {
    let out = String(raw ?? '').replace(/[@＠](全体成员|全体|所有人|大家|all)/gi, ' ');
    for (const { name } of names) {
      out = out.split(`@${name}`).join(' ').split(`＠${name}`).join(' ');
      if (/^[a-z0-9]+$/i.test(name) && name.length >= 2) {
        out = out.replace(new RegExp('(?<![a-z0-9])[@＠]?' + name + '(?![a-z0-9])', 'ig'), ' ');
      } else if (name.length >= 2) out = out.split(name).join(' ');
    }
    return out.replace(/\s+/g, ' ').replace(/^[\s，,：:]+|\s+$/g, '');
  }

  const stickerLabel = (sid) => String(stickers.find((s) => s.id === sid)?.label ?? '');
  const topicOf = (m) => state.openers.get(norm(m.x)) ?? (seedNorms.has(norm(m.x)) ? m.x : undefined);
  const opensTopic = (m) => !m.human && topicOf(m) !== undefined;

  function read(message) {
    const text = strip(message.x);
    if (!text) {
      if (message.sid) {
        const cats = classify(stickerLabel(message.sid));
        return { text, cats: cats[0] === '泛' ? ['图'] : cats };
      }
      return { text, cats: /[@＠]/.test(message.x) ? ['应声'] : ['泛'] };
    }
    const topic = message.human ? '' : topicOf(message) ?? '';
    const cats = classify(topic && topic !== message.x ? `${topic} ${text}` : text);
    if (RUMOR.test(text)) return { text, cats: ['问', ...cats.filter((c) => c !== '问' && c !== '泛')] };
    return { text, cats };
  }

  // 往前找仍在聊的实质话题，不越过最近一次开新话题的地方
  function threadCat(list, end) {
    for (let i = end - 1; i >= Math.max(0, end - 10); i--) {
      const cat = read(list[i]).cats.find((c) => !MOMENT.has(c));
      if (cat) return cat;
      if (opensTopic(list[i])) break;
    }
    return '';
  }

  // 找出当前话头（最近的人类发言或开场白），以及谁已经接过
  function analyze(list) {
    let at = list.length - 1;
    while (at >= 0 && !list[at].human && !opensTopic(list[at])) at--;
    const anchor = list[at];
    let from = list.length - 1; // 当前话题从哪条开始
    while (from > 0 && !opensTopic(list[from])) from--;
    let cluster = [];
    if (anchor?.human) {
      for (let i = at; i >= 0 && cluster.length < 4 && list[i].human && anchor.t - list[i].t < CLUSTER_MS; i--) {
        cluster.unshift(list[i]);
      }
    } else if (anchor) cluster = [anchor];

    const after = anchor ? list.slice(at + 1).filter((m) => !m.human && (anchor.human || m.p !== anchor.p)) : [];
    const entries = cluster.map(read);
    let cats = entries.length ? mergeCats(entries) : [threadCat(list, list.length) || '泛'];
    const text = entries.map((e) => e.text).join(' ');

    let followP = 0;
    const start = at - cluster.length + 1;
    const prev = list[start - 1];
    if (anchor?.human && prev && !prev.human && anchor.t - prev.t < CLUSTER_MS) {
      const latest = entries[entries.length - 1].text;
      const tied = TIED.test(latest) && latest.length <= 12;
      if (tied || FOLLOW.test(latest) || (cats[0] === '问' && latest.length <= 8)) {
        followP = prev.p;
        const thread = tied && WEAK.has(cats[0]) ? threadCat(list, start) : '';
        // 追问原因时先答问题，其余接着原话题说
        if (thread) cats = WHY.test(latest) ? ['问', thread] : [thread, cats[0]];
      }
    }

    // 眼前这句在打听时间或人数时，只当提问处理，不让早先的话题抢走
    const fact = Boolean(anchor?.human) && asksFact(entries[entries.length - 1].text)
      && !cats.some((c) => INVITES.includes(c));
    if (fact) cats = ['问'];

    const raw = cluster.map((m) => m.x).join(' ');
    return {
      anchor, at, cluster, cats, text, followP, from, fact,
      responders: new Set(after.map((m) => m.p)),
      botLines: after.length,
      serious: SERIOUS.test(raw) || cats[0] === '难过' || cats[0] === '生病',
      crisisNow: Boolean(anchor?.human) && CRISIS.test(raw),
      crisisRecent: list.slice(-12).some((m) => m.human && CRISIS.test(m.x)),
    };
  }

  // 这句话是对谁说的：引用了谁就找谁，除非同时明确 @ 了别人
  function targetsOf(m) {
    const { strong } = mentionsOf(m);
    const quoted = m.q?.p;
    if (quoted && quoted !== m.p && (!strong.size || strong.has(quoted))) return [quoted];
    return [...strong].filter((pid) => pid !== m.p);
  }

  const hasTopic = (m) => read(m).cats.some((c) => !WEAK.has(c));
  // 只是在接着追问，没有带出新话题
  function keepsAsking(m) {
    const text = strip(m.x);
    return isNudge(text) || isPing(text) || (CLARIFY.test(text) && !hasTopic(m));
  }

  /**
   * 最新一句真人发言是不是在要某个人解释或接着说。
   * 自己点名或引用了就找那个人；只是短促追问，就往前找几分钟内最近一次点名或引用。
   * 中间出现过新话题就不再往前找。返回 { targets, src, explain }，不是这种情况返回 null。
   */
  function directed(list, at, now) {
    const anchor = list[at];
    if (!anchor?.human || now - anchor.t >= FRESH_MS || mentionsOf(anchor).all) return null;
    const text = strip(anchor.x);
    const own = targetsOf(anchor);
    if (own.length) {
      const plain = !hasTopic(anchor);
      if (isPing(text)) return { targets: own, src: at, explain: false };
      if (isNudge(text) || CLARIFY.test(text)) return { targets: own, src: at, explain: plain || Boolean(anchor.q) };
      const asks = /[?？]/.test(text) || read(anchor).cats.includes('问');
      return anchor.q && own.includes(anchor.q.p) && asks ? { targets: own, src: at, explain: plain } : null;
    }
    if (!keepsAsking(anchor)) return null;
    // “啥”接的是前一个人那句话。先找说话的人，避免旁人拿更早的话题来接。
    const prev = list[at - 1];
    if (prev && !prev.human && prev.p && anchor.t - prev.t < CLUSTER_MS
        && /^(?:啥|什么|说啥|你说啥|你说什么)[啊呀]?[?？!！。]*$/u.test(text.trim())) {
      return { targets: [prev.p], src: at, explain: true };
    }
    for (let i = at - 1; i >= 0; i--) {
      const m = list[i];
      if (anchor.t - m.t >= CLUSTER_MS || opensTopic(m)) return null;
      if (!m.human) continue;
      if (mentionsOf(m).all) return null;
      const targets = targetsOf(m);
      if (targets.length) return { targets, src: i, explain: Boolean(m.q) || CLARIFY.test(m.x) || isNudge(strip(m.x)) };
      if (!keepsAsking(m)) return null;
    }
    return null;
  }

  // 尚未得到回应的点名，新的优先；换过话题后，之前的点名不再追答
  function findMention(list, candidates, now, { botLines, from, at, cluster }) {
    const turnsAway = (m) => mentionsOf(m).all || targetsOf(m).length > 0 || (!keepsAsking(m) && hasTopic(m));
    let moved = false; // 比眼前这条更新的真人发言里，是否已经转去说别的
    const first = Math.max(from, list.length - 10);
    const order = [];
    for (let i = list.length - 1; i >= first; i--) if (list[i].human) order.push(i);
    if (list.length && !list[list.length - 1].human) order.push(list.length - 1);
    for (const i of order) {
      const m = list[i];
      if (now - m.t > FRESH_MS) continue;
      // 用户已经转去说别的：隔着别人发言的旧点名、没等到的解释都不再追
      const stale = moved && m.human && (i <= at - cluster.length || keepsAsking(m));
      if (m.human) moved ||= turnsAway(m);
      if (stale) continue;
      for (const pid of mentionsOf(m).strong) {
        const key = `${m.t}|${m.x}|${pid}`;
        if (!candidates.includes(pid) || pid === m.p || state.declined.has(key)) continue;
        if (list.slice(i + 1).some((x) => x.p === pid)) continue;
        // 角色之间互相点名不强制，防止来回喊个没完
        if (m.human || (i === list.length - 1 && botLines < 8 && random() < 0.8)) return { pid, key, message: m };
      }
    }
    return null;
  }

  // ───── 选人与决策 ─────

  function weighted(items, weights) {
    const total = weights.reduce((a, b) => a + b, 0);
    let r = random() * total;
    for (let i = 0; i < items.length; i++) {
      r -= weights[i];
      if (r < 0) return items[i];
    }
    return items[items.length - 1];
  }

  function choose(pool, list, hint, now) {
    const hour = new Date(now).getHours();
    const turns = new Map(); // 按“轮次”而非条数统计最近谁说得多
    list.slice(-16).forEach((m, i, arr) => {
      if (!m.human && arr[i - 1]?.p !== m.p) turns.set(m.p, (turns.get(m.p) ?? 0) + 1);
    });
    const weights = pool.map((pid) => {
      const role = roles.get(pid);
      let w = Math.min(1, Math.max(0.01, Number(role.weight) || 0.3)) ** 0.75;
      const byHour = Number(role.hours?.[hour] ?? 1);
      w *= Math.max(0.03, Number.isFinite(byHour) ? byHour : 1);
      const familiar = (role.topics ?? []).filter((t) => t && ((t.length > 1 && hint.text.includes(t)) || hint.cats.includes(t))).length;
      w *= 1 + Math.min(familiar, 3) * 1.2;
      const peer = Number(role.peers?.[hint.prevP]);
      if (peer > 0) w *= Math.min(6, Math.max(0.05, peer));
      w /= 1 + 1.1 * (turns.get(pid) ?? 0);
      if (pid === hint.followP) w *= 12;
      if (hint.weak?.has(pid)) w *= 4;
      if (hint.responders?.has(pid)) w *= 0.25;
      if (tuned(pid, 'eager')) w *= 0.3;
      if (tuned(pid, 'more')) w *= 1.8;
      if (hint.asking && tuned(pid, 'ask')) w *= 0.4; // 少让 TA 抛出问句话题
      return w;
    });
    return weighted(pool, weights);
  }

  function sampleGoal(pid, type) {
    const burst = roles.get(pid).burst ?? {};
    let probs = (burst[type] ?? burst.all ?? []).slice(0, MAX_LINES).map((n) => Math.max(0, Number(n) || 0));
    if (!probs.some((n) => n > 0)) probs = [0.6, 0.25, 0.1, 0.04, 0.01];
    const goal = weighted(probs.map((_, i) => i + 1), probs);
    if (tuned(pid, 'long')) return Math.ceil(goal / 2);
    return tuned(pid, 'more') ? Math.min(MAX_LINES, goal + 1) : goal;
  }

  function pickSeed(list, cats) {
    const said = new Set(list.map((m) => norm(m.x)));
    const fresh = seeds.filter((s) => !state.usedSeeds.has(s) && !said.has(norm(s)));
    if (!fresh.length) return '';
    const near = new Set(NEARBY.filter((g) => cats.some((c) => g.includes(c))).flat());
    return weighted(fresh, fresh.map((s) => (classify(s).some((c) => near.has(c)) ? 4 : 1)));
  }

  function topicPlan(list, candidates, seed, now) {
    const last = list[list.length - 1];
    const others = candidates.filter((p) => !(last && !last.human && last.p === p));
    const cats = seed ? classify(seed) : ['开场'];
    const hint = { text: seed, cats, asking: /[?？]|[吗呢][~～。！!]*$/.test(seed) };
    const pid = choose(others.length ? others : candidates, list, hint, now);
    return { pid, goal: sampleGoal(pid, 'open'), kind: seed ? 'seed' : 'open', seed, cats, text: seed, topic: true };
  }

  function decide(list, candidates, seed, auto, fp, now) {
    const newTopic = (cats) => topicPlan(list, candidates, pickSeed(list, cats), now);
    if (!candidates.length) return null;
    if (state.quiet.fp !== fp) state.quiet = { fp, n: 0 };
    const last = list[list.length - 1];
    // 自动模式下，用户刚问出口的时间、人数问题排在开场话题前面
    const questioned = auto && last?.human && asksFact(strip(last.x));
    if (seed && !questioned && !(auto && state.usedSeeds.has(seed))) return topicPlan(list, candidates, seed, now);

    if (!last) return newTopic([]);

    const info = analyze(list);
    const { anchor, cats, responders } = info;
    const marks = anchor?.human ? mentionsOf(anchor) : { strong: new Set(), weak: new Set(), all: false };
    const hint = { text: info.text, cats, followP: anchor?.q?.p || info.followP, weak: marks.weak, prevP: anchor?.p ?? last.p };
    const base = { cats, text: info.text, fact: info.fact, serious: info.serious || info.crisisRecent, seed: '', kind: 'reply' };

    if (info.crisisNow && !responders.size) {
      const named = candidates.filter((p) => marks.strong.has(p));
      const pid = choose(named.length ? named : candidates, list, hint, now);
      return { ...base, pid, goal: 2, crisis: true };
    }

    // 追问和要求解释：由当事人接一次，旁人不抢答也不附和
    const follow = info.crisisNow ? null : directed(list, info.at, now);
    const wanted = follow ? follow.targets.filter((p) => candidates.includes(p)) : [];
    const followKey = (p) => `${anchor.t}|${anchor.x}|${p}`;
    const owner = wanted.find((p) => !responders.has(p) && !state.declined.has(followKey(p)));
    if (owner) {
      const source = list[follow.src];
      const answered = list.slice(follow.src + 1, info.at).some((m) => !m.human && m.p === owner);
      const explain = follow.explain || answered;
      // 当初的问题还没人答过，就接着答那个问题
      const own = explain || info.cluster.includes(source) ? { cats, text: info.text, fact: info.fact }
        : { ...read(source), fact: asksFact(strip(source.x)) };
      const goal = sampleGoal(owner, 'reply');
      const serious = base.serious || SERIOUS.test(source.x);
      return {
        ...base, ...own, pid: owner, pending: true, mention: followKey(owner), serious,
        explain,
        goal: serious ? Math.min(goal, 2) : goal,
      };
    }

    const mention = wanted.length ? null : findMention(list, candidates, now, info);
    if (mention) {
      const inCluster = info.cluster.includes(mention.message);
      const own = inCluster ? { cats, text: info.text } : read(mention.message);
      const goal = sampleGoal(mention.pid, 'reply');
      return {
        ...base, pid: mention.pid, cats: own.cats, text: own.text, pending: true, mention: mention.key,
        fact: inCluster ? info.fact : mention.message.human && asksFact(own.text),
        serious: base.serious || SERIOUS.test(mention.message.x),
        goal: base.serious ? Math.min(goal, 2) : goal,
      };
    }

    const k = responders.size;
    let chance = 0;
    let ended = false;
    if (info.crisisRecent && !anchor?.human) ended = true;
    else if (info.crisisNow) ended = true; // 危机关怀只发一次，不围观
    else if (wanted.length) ended = true; // 当事人已经接过或选择不说
    else if (anchor && now - anchor.t < FRESH_MS) {
      const cap = marks.all ? MAX_LINES : CAP[cats[0]] ?? 3;
      if (!k) {
        chance = !anchor.human ? 0.8 : marks.all ? 1 : EAGER.has(cats[0]) ? 0.97
          : cats[0] === '泛' ? 0.85 : cats[0] === '笑' || cats[0] === '图' ? 0.6 : 0.93;
        // 点名的是在场角色以外的人时，旁人少插嘴
        // 追问的当事人不在场也一样；只剩一个人可选时是用户专门请 TA 说，不压
        if (candidates.length > 1 && ((marks.strong.size && !candidates.some((p) => marks.strong.has(p))) || follow)) chance *= 0.25;
      } else if (k < cap && info.botLines < 10) {
        chance = (auto ? 0.65 : 0.4) * (FESTIVE.has(cats[0]) ? 0.92 : 0.75) ** (k - 1);
        if (info.serious) chance *= 0.4;
      } else ended = true;
    } else if (!anchor && now - last.t < FRESH_MS && list.filter((m, i) => m.p !== list[i - 1]?.p).length < 5) {
      chance = 0.55;
    } else ended = true;

    // 同一语境下反复没人接，意愿逐次减弱
    chance *= 0.5 ** state.quiet.n;

    if (random() < chance) {
      // 连续接话时不让刚说完的人再抢一轮
      const pool = candidates.filter((p) => !(!last.human && last.p === p));
      if (pool.length) {
        const pid = choose(pool, list, { ...hint, responders: k ? responders : null, prevP: last.p }, now);
        // 嫌 TA 接话太勤：已经有人接过时，一半情况就不凑这个热闹
        if (!(k && tuned(pid, 'eager') && random() < 0.5)) {
          const goal = sampleGoal(pid, anchor?.human && !k ? 'reply' : 'all');
          const short = info.serious || ['晚安', '告辞', '早', '谢'].includes(cats[0]);
          return { ...base, pid, goal: short ? Math.min(goal, 2) : goal, pending: Boolean(anchor?.human) && !k };
        }
      }
    }

    // 话头凉了才偶尔另起话题
    const waiting = last.human && state.quiet.n < 3;
    if (auto && !info.crisisRecent && !waiting) {
      const age = now - last.t;
      const farewell = cats[0] === '晚安' || cats[0] === '告辞';
      let fresh = age > 180_000 ? 0.6 : farewell ? 0 : age > 45_000 ? 0.25
        : state.quiet.n >= 4 ? 0.2 : ended ? 0.03 : 0;
      if (random() < fresh) return newTopic(cats);
    }
    state.quiet.n++;
    return null;
  }

  function findSticker(plan, list) {
    const hint = STICKER_HINT[plan.cats[0]];
    if (!hint || plan.serious || plan.topic || random() >= (tuned(plan.pid, 'emoji') ? 0.03 : 0.18)) return '';
    const recent = new Set(list.slice(-10).map((m) => m.sid));
    const pool = stickers.filter((s) => s.owners?.includes(plan.pid) && hint.test(s.label ?? '') && !recent.has(s.id));
    return pool.length ? pool[Math.floor(random() * pool.length)].id : '';
  }

  // ───── 输出 ─────

  function finish(plan, list, texts, remaining) {
    if (plan.topic) {
      if (plan.seed) state.usedSeeds.add(plan.seed);
      for (const text of texts) state.openers.set(norm(text), plan.seed || text);
      bounded(state.openers, 60);
    }
    const items = texts.map((x) => ({ x, sid: '' }));
    const sid = plan.crisis || plan.explain || plan.cats[0] === '真人' || items.length >= MAX_LINES ? '' : findSticker(plan, list);
    if (sid) items.push({ x: '', sid });
    const lines = items.map((item, i) => ({
      ...item,
      after: Math.round(i === 0
        ? 500 + random() * (plan.mention ? 700 : 1600)
        : 400 + Math.min(item.x.length, 40) * 60 + random() * 700),
    }));
    const out = { p: plan.pid, lines, source: 'gpt', reason: '' };
    if (Number.isFinite(remaining)) out.remaining = remaining;
    return out;
  }

  // ───── 云端 ─────

  function toHistory(list) {
    return list.map((m) => {
      const sticker = m.sid ? `[表情：${stickerLabel(m.sid) || '贴图'}]` : '';
      const text = disguise.hide([m.x.trim(), sticker].filter(Boolean).join(' '));
      // 先隐去昵称再截短，免得截出半个昵称
      const quote = m.q ? [...disguise.hide(m.q.x).trim()].slice(0, QUOTE_MAX).join('') : '';
      return { p: m.p, x: clip(text, 180), human: m.human, ...(quote ? { q: { p: m.q.p, x: quote } } : {}) };
    }).filter((m) => m.x).slice(-12);
  }

  // 过滤复读、刷屏和替别人代言
  function sanitize(say, pid, list) {
    const own = new Set(names.filter((n) => n.pid === pid).map((n) => n.name));
    const known = new Set([...names.map((n) => n.name), '我', '你', '访客', '用户', '群友']);
    const seen = new Set(list.slice(-30).map((m) => norm(m.x)));
    const humans = list.slice(-12).filter((m) => m.human).map((m) => norm(m.x)).filter((t) => t.length >= 8);
    const out = [];
    for (const piece of say.filter((s) => typeof s === 'string').flatMap((s) => s.split(/[\r\n]+/))) {
      let text = disguise.show(piece.replace(/[\u0000-\u001f\u007f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim());
      const prefix = text.match(/^[[【]?([^\]】：:\s]{1,16})[\]】]?\s*[：:]\s*/);
      if (prefix && own.has(prefix[1])) text = text.slice(prefix[0].length);
      else if (prefix && known.has(prefix[1])) continue;
      text = clip(text.replace(/(.)\1{8,}/gu, (_, c) => c.repeat(8)).replace(/(.{2,8}?)\1{4,}/gu, '$1$1$1'), 180);
      const n = norm(text);
      if (!text || seen.has(n)) continue;
      if (n.length >= 8 && humans.some((h) => n.includes(h) || h.includes(n))) continue;
      seen.add(n);
      out.push(text);
      if (out.length === MAX_LINES) break;
    }
    return out;
  }

  function coolDown(code) {
    const fails = state.cloud.fails + 1;
    const factor = STICKY.has(code) ? 1 : Math.min(8, 2 ** (fails - 1));
    state.cloud = { code, fails, until: Date.now() + COOLDOWN[code] * factor };
  }

  async function remote(plan, list, { messages, auto, signal, fp, mark }) {
    // 回复每个语境只请求一次；自动开话题另算一次
    const key = plan.kind === 'reply' ? fp : auto ? `${fp}|topic` : `${fp}|topic|${plan.seed}`;
    const before = state.context.get(key);
    if (before === 'empty' || (before && auto)) {
      state.quiet.n++;
      return silent();
    }
    if (Date.now() < state.cloud.until && (auto || STICKY.has(state.cloud.code))) {
      return silent(state.cloud.code);
    }

    const body = {
      pid: plan.pid, goal: plan.goal, kind: plan.kind, seed: clip(disguise.hide(plan.seed), 140), history: toHistory(list),
    };
    const tune = state.tunes.get(plan.pid);
    if (tune) body.tune = [...tune];
    const controller = new AbortController();
    const flight = { controller, mark, superseded: false };
    const relay = () => controller.abort();
    const interrupted = () => silent(flight.superseded ? 'INTERRUPTED' : 'ABORTED');
    signal?.addEventListener('abort', relay, { once: true });
    state.flight = flight;
    state.context.set(key, 'sent');
    bounded(state.context);

    let response;
    try {
      const aborted = new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true });
      });
      response = await Promise.race([(async () => box.generate(body, controller.signal))(), aborted]);
      if (!Array.isArray(response?.say)) throw Object.assign(new Error('UPSTREAM'), { code: 'UPSTREAM' });
    } catch (error) {
      if (controller.signal.aborted) return interrupted();
      const code = Object.hasOwn(COOLDOWN, error?.code) ? error.code : 'UPSTREAM';
      coolDown(code);
      if (humanMark(messages) !== mark) return silent('INTERRUPTED');
      state.context.delete(key);
      return silent(code);
    } finally {
      signal?.removeEventListener('abort', relay);
      if (state.flight === flight) state.flight = null;
    }

    if (controller.signal.aborted) return interrupted();
    state.cloud = { until: 0, code: '', fails: 0 };
    if (response.remaining === 0) coolDown('QUOTA');
    if (humanMark(messages) !== mark) return silent('INTERRUPTED', response.remaining);

    const texts = sanitize(response.say, plan.pid, list);
    if (!texts.length) {
      state.context.set(key, 'empty');
      if (plan.mention) state.declined.add(plan.mention);
      if (plan.seed) state.usedSeeds.add(plan.seed);
      bounded(state.declined);
      return silent('', response.remaining);
    }
    state.context.delete(key);
    return finish(plan, list, texts, response.remaining);
  }

  // 人类发言的指纹，用来发现“打断”
  function humanMark(messages) {
    let count = 0;
    let last = null;
    for (const m of messages) if (m?.human) { count++; last = m; }
    return `${count}|${last?.t}|${last?.x}|${last?.sid}`;
  }

  async function step({
    messages = [], self = 0, enabled = [], seed = '', auto = false, cloud = false, tuning = {}, signal,
  } = {}) {
    if (signal?.aborted) return silent('ABORTED');
    if (!cloud) return silent('OFFLINE');
    const mark = humanMark(messages);
    if (state.flight && !state.flight.controller.signal.aborted) {
      if (state.flight.mark === mark) return silent('BUSY');
      state.flight.superseded = true; // 有人插话，作废旧请求
      state.flight.controller.abort();
    }

    const now = Date.now();
    const list = messages.slice(-SCAN)
      .filter((m) => m && Number.isInteger(m.p) && m.p >= 0)
      .map((m) => ({
        p: m.p, x: String(m.x ?? ''), human: Boolean(m.human),
        t: Number.isFinite(m.t) ? m.t : now, sid: m.sid || '', q: quoteOf(m),
      }));
    const candidates = [...new Set(enabled.map(Number))].filter((p) => roles.has(p) && p !== Number(self));
    state.tunes = new Map(candidates.map((p) => [p, cleanTunes(tuning?.[p])]).filter(([, codes]) => codes.length));
    const tail = messages[messages.length - 1];
    const fp = `${messages.length}|${tail?.t}|${tail?.p}|${tail?.x}|${tail?.sid}`;
    const topic = clip(String(seed ?? '').trim(), 140);

    const plan = decide(list, candidates, topic, auto, fp, now);
    if (!plan) return silent();
    return remote(plan, list, { messages, auto, signal, fp, mark });
  }

  // 用户手动重连成功后调用：只清云端故障冷却，语境、语料和调度记录都保留
  function resetCloud() {
    state.cloud = { until: 0, code: '', fails: 0 };
  }

  return { step, resetCloud };
}
