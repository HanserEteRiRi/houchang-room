// 群聊调度器 + 离线对话引擎。
// 每次 step 最多让一位角色说 0~5 条；云端模式每步至多请求一次，失败就地降级，不换人、不重试。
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
// 名字同时是角色语料 lines 的 key；没有对应语料时看 BASIC，再没有才走兜底。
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
// 本地没有事实来源，只能老实说不清楚或轻声追问
const UNSURE = ['这个我还不确定', '我也没看到准信', '不清楚欸，有人知道吗', '我这边没有确切消息', '等个知道的说一下吧'];

// 通用接话：角色没有对应语料时才用。语气中性，保证答得上问题
const BASIC = {
  约演出: ['想去，哪天呀', '是谁的演出呀', '我可以，几点开场', '算我一个，票好买吗', '有点心动，在哪边演呀', '这次去不了，你们看完回来讲讲'],
  约饭: ['{food}可以，约几点', '可以啊，约几点', '算我一个', '在哪边吃呀', '今天不太行，改天叫我'],
  约玩: ['可以啊，几点', '算我一个', '好啊，哪天', '还差几个人呀', '我看看那天有没有空', '这次来不了，下次叫我'],
  吃什么: ['想吃点热乎的', '盖饭吧，快', '我也在纠结这个', '选最近的那家，省得想'],
  偷吃: ['不是我，我刚进来', '先看看谁最安静', '我作证，我什么都没看见', '节哀，再买一份吧'],
  故障: ['先重新连一下试试', '重启过了吗', '换个设备试试，看是哪边的问题', '是突然这样的吗'],
  问: ['这个我还真不清楚', '我也想知道', '不太确定，等个懂的'],
};
// 角色自己的闲聊句里，整句是“表态但不挑”的，也能答这类问题；比中性兜底更像本人
const EITHER = /^(我)?(觉得)?(都(行|可以|好|成|喜欢|ok)|随便|哪个都(行|可以|好)|看(你|你们|心情|情况)|(好|有点)?(难选|纠结))(啊|呀|吧|啦|哦|呢)?[~～。！!…]*$/i;
const COMPATIBLE = { 二选一: EITHER, 要不要: EITHER };
// 实测怎么接都不通顺的生造词，语料里有也不说
const ODD = /^超约/;

const WEAK = new Set(['泛', '问', '笑', '离谱', '图']);
// 一次性的反应类话题：不会延续成“当前话题”
const MOMENT = new Set(['应声', '真人', '纠正', '拆台', '晚安', '告辞', '作罢', '谢', '早', '笑', '离谱', '二选一', '要不要', '数目', '问', '泛', '开场', '图']);
// 同一话头最多几个人接
const CAP = { 真人: 1, 纠正: 1, 应声: 1, 谢: 1, 作罢: 2, 告辞: 2, 难过: 2, 生病: 2, 生日: 4, 中票: 4 };
const FESTIVE = new Set(['生日', '中票', '早', '晚安']);
const INVITES = ['约演出', '约饭', '约玩'];
const EAGER = new Set(['问', '求助', '二选一', '要不要', '数目', '应声', '纠正', '生日', '故障', ...INVITES]);
// 在等一个答复：接不上就说不清楚，不能拿闲话搪塞
const ASKING = new Set(['问', '求助', '二选一', '要不要', '数目', '求歌', '吃什么', '偷吃', ...INVITES]);
// 一次只表一个态，避免同一个人前一句答应、后一句推辞
const ONCE = new Set(['应声', '纠正', '故障', ...ASKING]);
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

// 口吻偏好要避开的说法；没有别的可选时仍会照常使用
const DISLIKE = {
  ask: /[?？]|[吗呢][~～。！!]*$/,
  advice: /建议|推荐|应该|最好|不如|记得|试试|别忘了|要不你|你(可以|得|先|就)/,
  sure: /肯定|绝对|必须|一定|当然|百分百|毫无疑问|永远|从来|根本|稳了|[!！]{2,}/,
  emoji: /\p{Extended_Pictographic}|\[[^[\]]{1,6}\]/u,
};

const CRISIS = /不想活|想去死|自杀(?!式)|轻生|结束(自己的)?生命|活不下去|活着(真)?没(什么)?意思|自残|伤害自己/;
const SERIOUS = /去世|过世|离世|葬礼|重病|(?<![懒尬男症])癌|住院|车祸|地震|失业|被裁|分手|离婚|抑郁|霸凌|被打|被骗/;
const RUMOR = /听说|新闻|官宣|爆料|真的假的/;
const FOLLOW = /^(那|所以|然后|为什么|为啥|怎么说|具体|还有|比如|真的|你)|呢[?？]?$/;
// 自己没有新话题、明显接着上一条说的短句，才沿用正在聊的话题
const TIED = /^(那|所以|然后|为什么|为啥|怎么说|具体|还有|比如|真的|我也|也想|带我|算我|加我|同去|走起|好啊|行啊|可以)|呢[?？]?$/;
const WHY = /^(为什么|为啥|怎么说|具体)/;
const FOOD = /火锅|烧烤|拉面|寿司|奶茶|咖啡|蛋糕|麻辣烫|炸鸡|披萨|汉堡|米线|螺蛳粉|饺子|包子|面条|盖饭|咖喱|烤肉|串串|小龙虾|冰淇淋|布丁|夜宵|沙拉|馄饨|煎饼|泡面|便当/;
// “不想吃火锅”“火锅吃腻了”里的火锅不能拿来接话；“要不要”“不如”不算否定
const NO_FOOD = new RegExp(`((?<![要能想是去吃])不(?!如|妨)|别|戒|讨厌|除了)[^，。！!?？]{0,3}(${FOOD.source})|(${FOOD.source})[^，。！!?？]{0,2}(吃腻|不好吃|难吃)`);

const CRISIS_LINES = [
  '看到你这么说，我很担心你。',
  '如果现在有伤害自己的念头，请马上联系身边信任的人，或拨打当地急救电话、心理援助热线，别一个人扛着。',
];
const HONEST_LINE = '我是这个虚构群聊里的 AI 角色，不是真人。';
const DISCLOSES = /(是|只是|算是)[^，。不]{0,8}(ai|虚构|机器人|程序|模拟|角色|bot)|不是(真人|活人)|虚构/i;
const DENIES = /不是(ai|机器|程序|bot|虚构)/i;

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

// 只从语境里明确出现的短词取占位内容
function extractSlots(text, cats) {
  const slots = {};
  const food = NO_FOOD.test(text) ? null : text.match(FOOD);
  if (food) slots.food = food[0];
  const song = text.match(/《([^《》]{1,16})》/);
  if (song) slots.song = song[1];
  // “第三首”“周三场”是序数，不是数量
  const num = text.match(/(?<![第周期月\d.:：两二三四五六七八九十])(\d{1,4}|[两二三四五六七八九十]{1,3})(?=个|张|首|场|次|点|天|人|块|抽|连)/);
  if (num) slots.num = num[1];
  const pair = cats.includes('二选一') && text.match(/([^\s，,。！!?？、；;:：]{1,12})还是([^\s，,。！!?？、；;:：呢啊呀]{1,8})/);
  if (pair) {
    const x = pair[1].replace(/^.*(?:吃|喝|选|听|看|买|去|玩|要|是|用)/, '');
    const y = pair[2].replace(/^(?:吃|喝|选|听|看|买|去|玩|要|是|用)/, '');
    // 切在词中间会剩下“的歌”这类残片，宁可不填
    const whole = (s) => s && s.length <= 6 && !/^[的了过着得地]/.test(s);
    if (whole(x) && whole(y)) Object.assign(slots, { x, y });
  }
  return slots;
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

// 场景的主题：开头那句点到的，或至少两句都提到的
function themeOf(bubbles) {
  const hits = bubbles.map((b) => classify(b.x).filter((c) => !MOMENT.has(c)));
  const theme = [...new Set(hits.flat())].filter((c) => hits[0].includes(c) || hits.filter((h) => h.includes(c)).length > 1);
  return theme.length ? theme : ['泛'];
}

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

  // 预写短场景：只在离线自动聊天开新话题时用，一步只演一个人的话，不会拿来回答用户
  const bubbleKey = (m) => `${m.p}|${norm(m.x)}`;
  const scenes = (Array.isArray(data.openings) ? data.openings : [])
    .filter((s) => Array.isArray(s) && s.length && s.every((b) => roles.has(b?.p) && typeof b.x === 'string' && b.x.trim()))
    .map((s) => {
      const bubbles = s.map((b) => ({ p: b.p, x: b.x.trim() }));
      return { bubbles, speakers: [...new Set(bubbles.map((b) => b.p))], theme: themeOf(bubbles) };
    });
  const sceneHeads = new Map(scenes.map((scene) => [bubbleKey(scene.bubbles[0]), scene]));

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
    used: new Map(),       // pid -> 用过的语料
    usedSeeds: new Set(),
    usedScenes: new Set(),
    openers: new Map(),    // 开场白 -> 话题
    context: new Map(),    // 语境指纹 -> 云端请求结果（防重复消耗）
    declined: new Set(),   // 已经选择沉默的点名
    quiet: { fp: '', n: 0 },
    cloud: { until: 0, code: '', fails: 0 },
    flight: null,
    lastCat: '',
  };
  const tuned = (pid, code) => state.tunes.get(pid)?.includes(code) ?? false;

  // ───── 文本理解 ─────

  function mentionsOf(message) {
    const text = String(message.x ?? '');
    const strong = new Set();
    const weak = new Set();
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '@' && text[i] !== '＠') continue;
      const hit = names.find((n) => text.startsWith(n.name, i + 1));
      if (hit) names.filter((n) => n.name === hit.name).forEach((n) => strong.add(n.pid));
    }
    if (message.human) {
      for (const { name, pid } of names) {
        if (name.length < 2 || strong.has(pid) || !text.includes(name)) continue;
        const rest = text.slice(name.length);
        if (text.startsWith(name) && /^($|[\s，,：:!！?？~]|呢|在吗|在不|你)/.test(rest)) strong.add(pid);
        else weak.add(pid);
      }
    }
    return { strong, weak, all: /[@＠](全体|所有人|大家|all)/i.test(text) };
  }

  // 去掉点名和称呼后再识别话题，避免名字里的字造成误判
  function strip(raw) {
    let out = String(raw ?? '').replace(/[@＠](全体成员|全体|所有人|大家|all)/gi, ' ');
    for (const { name } of names) {
      out = out.split(`@${name}`).join(' ').split(`＠${name}`).join(' ');
      if (name.length >= 2) out = out.split(name).join(' ');
    }
    return out.replace(/\s+/g, ' ').replace(/^[\s，,：:]+|\s+$/g, '');
  }

  const stickerLabel = (sid) => String(stickers.find((s) => s.id === sid)?.label ?? '');
  const topicOf = (m) => state.openers.get(norm(m.x)) ?? (seedNorms.has(norm(m.x)) ? m.x : undefined);
  const sceneOf = (m) => (m.human ? undefined : sceneHeads.get(bubbleKey(m)));
  const opensTopic = (m) => !m.human && (topicOf(m) !== undefined || sceneOf(m) !== undefined);

  function read(message) {
    const text = strip(message.x);
    const scene = sceneOf(message);
    if (scene) return { text, cats: scene.theme };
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
      anchor, cluster, cats, text, followP, from, fact,
      responders: new Set(after.map((m) => m.p)),
      botLines: after.length,
      serious: SERIOUS.test(raw) || cats[0] === '难过' || cats[0] === '生病',
      crisisNow: Boolean(anchor?.human) && CRISIS.test(raw),
      crisisRecent: list.slice(-12).some((m) => m.human && CRISIS.test(m.x)),
    };
  }

  // 尚未得到回应的点名；换过话题后，之前的点名不再追答
  function findMention(list, candidates, now, { botLines, from }) {
    for (let i = Math.max(from, list.length - 10); i < list.length; i++) {
      const m = list[i];
      if (now - m.t > FRESH_MS) continue;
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
    const hint = { text: seed, cats, asking: DISLIKE.ask.test(seed) };
    const pid = choose(others.length ? others : candidates, list, hint, now);
    return { pid, goal: sampleGoal(pid, 'open'), kind: seed ? 'seed' : 'open', seed, cats, text: seed, topic: true };
  }

  // 场景里从 at 开始、同一个人连着说的几句
  function scenePlan({ bubbles }, at) {
    const pid = bubbles[at].p;
    let end = at + 1;
    while (end < bubbles.length && end - at < MAX_LINES && bubbles[end].p === pid) end++;
    return { pid, goal: end - at, kind: 'scene', cats: ['泛'], texts: bubbles.slice(at, end).map((b) => b.x) };
  }

  // 接着演没说完的场景。进度直接从聊天记录里认：中间插进任何别的话，就不再往下演
  function continueScene(list, candidates, now) {
    const last = list[list.length - 1];
    if (!last || last.human || now - last.t >= FRESH_MS) return null;
    for (const scene of scenes) {
      if (!scene.speakers.every((p) => candidates.includes(p))) continue;
      for (let at = Math.min(scene.bubbles.length - 1, list.length); at > 0; at--) {
        const said = list.slice(-at);
        if (said.every((m, i) => !m.human && !m.sid && m.p === scene.bubbles[i].p && m.x === scene.bubbles[i].x)) return scenePlan(scene, at);
      }
    }
    return null;
  }

  function startScene(list, candidates, cats) {
    const said = new Set(list.map(bubbleKey));
    const fresh = scenes.filter((s) => !state.usedScenes.has(s) && !said.has(bubbleKey(s.bubbles[0]))
      && s.speakers.every((p) => candidates.includes(p)));
    if (!fresh.length) return null;
    const last = list[list.length - 1];
    const scene = weighted(fresh, fresh.map((s) => (s.theme.some((a) => cats.some((b) => related(a, b))) ? 4 : 1)
      * (last && last.p === s.bubbles[0].p ? 0.4 : 1)));
    state.usedScenes.add(scene);
    return scenePlan(scene, 0);
  }

  // 返回本步计划；null 表示没人说话。offline 表示离线自动聊天，只有它能用预写场景
  function decide(list, candidates, seed, auto, fp, now, offline) {
    const newTopic = (cats) => (offline && startScene(list, candidates, cats))
      || topicPlan(list, candidates, pickSeed(list, cats), now);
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
    const hint = { text: info.text, cats, followP: info.followP, weak: marks.weak, prevP: anchor?.p ?? last.p };
    const base = { cats, text: info.text, fact: info.fact, serious: info.serious || info.crisisRecent, seed: '', kind: 'reply' };

    if (info.crisisNow && !responders.size) {
      const named = candidates.filter((p) => marks.strong.has(p));
      const pid = choose(named.length ? named : candidates, list, hint, now);
      return { ...base, pid, goal: 2, crisis: true };
    }

    const mention = findMention(list, candidates, now, info);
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
    else if (anchor && sceneOf(anchor) && cats[0] === '泛') ended = true; // 场景已说完又认不出主题，不拿闲话硬接
    else if (anchor && now - anchor.t < FRESH_MS) {
      const cap = marks.all ? MAX_LINES : CAP[cats[0]] ?? 3;
      if (!k) {
        chance = !anchor.human ? 0.8 : marks.all ? 1 : EAGER.has(cats[0]) ? 0.97
          : cats[0] === '泛' ? 0.85 : cats[0] === '笑' || cats[0] === '图' ? 0.6 : 0.93;
        // 点名的是在场角色以外的人时，旁人少插嘴
        if (marks.strong.size && !candidates.some((p) => marks.strong.has(p))) chance *= 0.25;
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
      if (offline && age <= 180_000) {
        // 离线自聊：先冷场再转场；用户刚参与过的话题多等一拍。界面连续静默 3 步会停，所以第 3 步必转
        const wait = anchor?.human ? 2 : 1;
        fresh = farewell || state.quiet.n < wait ? 0 : state.quiet.n > 1 ? 1 : 0.7;
      }
      if (random() < fresh) return newTopic(cats);
    }
    state.quiet.n++;
    return null;
  }

  // ───── 本地语料 ─────

  // 按口吻偏好缩小选择范围，总是整组取舍；筛完没有剩下就放弃这项偏好
  function suit(pid, options) {
    let kept = options;
    for (const [code, re] of Object.entries(DISLIKE)) {
      if (!tuned(pid, code)) continue;
      const rest = kept.filter((option) => !option.some((line) => re.test(line)));
      if (rest.length) kept = rest;
    }
    const long = tuned(pid, 'long');
    if (long || tuned(pid, 'more')) {
      const size = (option) => option.join('').length;
      const sorted = [...kept].sort((a, b) => size(a) - size(b));
      const half = Math.ceil(sorted.length / 2);
      kept = long ? sorted.slice(0, half) : sorted.slice(-half);
    }
    return kept;
  }

  // heard：用户最近说过的话；styled：是否按口吻偏好挑选；fit：只用整组都匹配的本角色语料
  function pickOption(pid, cat, slots, blocked, { heard = [], styled = false, fit } = {}) {
    // 不把用户刚说的话换个标点再说一遍
    const echoes = (line) => {
      const n = norm(line);
      return n.length >= 4 && !FESTIVE.has(cat) && heard.some((h) => h.includes(n) || n.includes(h));
    };
    const usable = (source) => (source ?? [])
      .map((option) => (Array.isArray(option) ? option : [option]).map((line) => {
        let missing = false;
        const text = String(line).replace(/\{(\w+)\}/g, (_, key) => {
          if (Object.hasOwn(slots, key)) return slots[key];
          missing = true;
          return '';
        });
        return missing ? '' : text.trim();
      }))
      .filter((option) => option.length
        && option.every((line) => line && !ODD.test(line) && !blocked.has(norm(line)) && !echoes(line)));
    let options = usable(roles.get(pid).lines?.[cat]);
    if (fit) options = options.filter((option) => option.every((line) => fit.test(line)));
    else if (!options.length) options = usable(BASIC[cat]);
    if (!options.length) return [];
    const used = state.used.get(pid) ?? new Set();
    const key = (option) => `${cat}|${option.join('|')}`;
    const liked = styled ? suit(pid, options) : options;
    const unused = liked.filter((o) => !used.has(key(o)));
    const pool = unused.length ? unused : liked;
    const chosen = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
    used.delete(key(chosen));
    used.add(key(chosen));
    bounded(used, 80);
    state.used.set(pid, used);
    chosen.forEach((line) => blocked.add(norm(line)));
    return chosen;
  }

  function honestAnswer(pid) {
    const option = pickOption(pid, '真人', {}, new Set());
    const text = option.join('');
    return option.length && DISCLOSES.test(text) && !DENIES.test(text) ? option : [HONEST_LINE];
  }

  function compose(plan, list) {
    const { pid, goal, serious } = plan;
    const [main, second] = plan.cats;
    if (main === '真人') return honestAnswer(pid);
    const slots = extractSlots(plan.text, plan.cats);
    const blocked = new Set(list.slice(-40).map((m) => norm(m.x)));
    const heard = list.slice(-12).filter((m) => m.human).map((m) => norm(m.x)).filter((t) => t.length >= 4);
    // 时间、人数问题不用角色闲聊语料，免得答非所问或瞎猜数字；别人应过了就不再接
    if (plan.fact) {
      const fresh = plan.pending || plan.mention ? UNSURE.filter((line) => !blocked.has(norm(line))).map((line) => [line]) : [];
      const options = fresh.length ? suit(pid, fresh) : [];
      return options.length ? options[Math.floor(random() * options.length)] : [];
    }
    // 严肃时不按偏好筛掉关心的话
    const take = (cat, fit) => pickOption(pid, cat, slots, blocked, { heard, styled: !serious, fit });
    let parts = [];

    if (plan.topic) {
      if (plan.seed && !blocked.has(norm(plan.seed))) {
        // 话题前只加招呼式的短句；自带话题的开场白会和 seed 打架
        if (random() < 0.5) parts = take('开场').slice(0, 1).filter((x) => x.length <= 10 && classify(x).every((c) => MOMENT.has(c)));
        parts.push(plan.seed);
      } else parts = take('开场');
      return parts.slice(0, MAX_LINES);
    }

    // 主话题 -> 次话题 -> 有限兜底；接别人的话时宁可不说，也不硬聊
    const asking = plan.cats.some((c) => ASKING.has(c));
    const fallback = serious ? ['应声']
      : asking ? (plan.pending ? ['问'] : [])
        : plan.mention ? ['应声', '泛']
          : plan.pending || (state.lastCat !== '泛' && random() < 0.35) ? ['泛'] : [];
    const chain = [main, second, ...fallback].filter((c) => c && !(serious && ['笑', '拆台', '离谱'].includes(c)));
    let used = '';
    const fit = !serious && plan.pending ? COMPATIBLE[main] : undefined;
    for (const cat of chain) {
      // 轮到中性兜底前，先看本角色有没有接得上的话；仍按原话题记账，避免再连发闲话
      if (fit && cat === '问') {
        parts = [...take('泛', fit)];
        if (parts.length) { used = main; break; }
      }
      parts = [...take(cat)];
      if (parts.length) { used = cat; break; }
    }
    if (!parts.length) return [];
    state.lastCat = used;

    // 连发：先顺着同一语境里相近的另一个话头，再补一句同类；希望 TA 多说点时更容易补
    const more = !serious && !ONCE.has(used);
    if (more && goal > parts.length && second && second !== used && !MOMENT.has(second) && related(used, second)) parts.push(...take(second));
    if (more && goal >= (tuned(pid, 'more') ? 2 : 3) && goal > parts.length) parts.push(...take(used));
    return parts.slice(0, Math.min(MAX_LINES, Math.max(goal, 2)));
  }

  function findSticker(plan, list) {
    const hint = STICKER_HINT[plan.cats[0]];
    if (!hint || plan.serious || plan.topic || random() >= (tuned(plan.pid, 'emoji') ? 0.03 : 0.18)) return '';
    const recent = new Set(list.slice(-10).map((m) => m.sid));
    const pool = stickers.filter((s) => s.owners?.includes(plan.pid) && hint.test(s.label ?? '') && !recent.has(s.id));
    return pool.length ? pool[Math.floor(random() * pool.length)].id : '';
  }

  // ───── 输出 ─────

  function finish(plan, list, texts, source, reason, remaining) {
    if (plan.topic) {
      if (plan.seed) state.usedSeeds.add(plan.seed);
      for (const text of texts) state.openers.set(norm(text), plan.seed || text);
      bounded(state.openers, 60);
    }
    const items = texts.map((x) => ({ x, sid: '' }));
    const sid = plan.crisis || plan.cats[0] === '真人' || items.length >= MAX_LINES ? '' : findSticker(plan, list);
    if (sid) items.push({ x: '', sid });
    const lines = items.map((item, i) => ({
      ...item,
      after: Math.round(i === 0
        ? 500 + random() * (plan.mention ? 700 : 1600)
        : 400 + Math.min(item.x.length, 40) * 60 + random() * 700),
    }));
    const out = { p: plan.pid, lines, source, reason };
    if (Number.isFinite(remaining)) out.remaining = remaining;
    return out;
  }

  function local(plan, list, reason) {
    const texts = plan.texts ?? (plan.crisis ? CRISIS_LINES : compose(plan, list));
    if (texts.length) return finish(plan, list, texts, 'local', reason);
    state.quiet.n++; // 选中的人没话可接，也算一次冷场
    if (plan.mention) state.declined.add(plan.mention);
    return silent(reason);
  }

  // ───── 云端 ─────

  function toHistory(list) {
    return list.map((m) => {
      const sticker = m.sid ? `[表情：${stickerLabel(m.sid) || '贴图'}]` : '';
      const text = disguise.hide([m.x.trim(), sticker].filter(Boolean).join(' '));
      return { p: m.p, x: clip(text, 180), human: m.human };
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
      return local(plan, list, state.cloud.code);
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
      return local(plan, list, code);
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
    return finish(plan, list, texts, 'gpt', '', response.remaining);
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
        t: Number.isFinite(m.t) ? m.t : now, sid: m.sid || '',
      }));
    const candidates = [...new Set(enabled.map(Number))].filter((p) => roles.has(p) && p !== Number(self));
    state.tunes = new Map(candidates.map((p) => [p, cleanTunes(tuning?.[p])]).filter(([, codes]) => codes.length));
    const tail = messages[messages.length - 1];
    const fp = `${messages.length}|${tail?.t}|${tail?.p}|${tail?.x}|${tail?.sid}`;
    const topic = clip(String(seed ?? '').trim(), 140);

    const offline = auto && !cloud;
    const plan = (offline && !topic && continueScene(list, candidates, now))
      || decide(list, candidates, topic, auto, fp, now, offline);
    if (!plan) return silent();
    // 危机关怀与身份询问固定走本地，保证回答稳妥且不耗额度
    if (plan.crisis || plan.cats[0] === '真人' || !cloud) return local(plan, list, '');
    return remote(plan, list, { messages, auto, signal, fp, mark });
  }

  // 用户手动重连成功后调用：只清云端故障冷却，语境、语料和调度记录都保留
  function resetCloud() {
    state.cloud = { until: 0, code: '', fails: 0 };
  }

  return { step, resetCloud };
}
