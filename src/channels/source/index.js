// 按注册顺序加载所有来源渠道：搜索 tab 顺序、同 host 归属优先级与直连解析器 id 顺序都由此决定。
import "./impl/iqiyi.js";
import "./impl/qq.js";
import "./impl/youku.js";
import "./impl/mgtv.js";
import "./impl/bilibili.js";
import "./impl/olevod.js";

export {
  channelForPage,
  getChannel,
  hostMatchesDomain,
  listChannels,
} from "./contract.js";
export {
  directChannelsForPage,
  directResolverIds,
  loadPageDanmaku,
  loadPageEpisodes,
  loadPageLookup,
  searchChannels,
} from "./service.js";
