import { defineChannel } from "../contract.js";
import {
  isOlevodPageUrl,
  loadOlevodEpisodes,
  resolveOlevod,
  searchOlevod,
} from "../../../providers/olevod.js";

export const olevod = defineChannel({
  id: "olevod",
  name: "欧乐影院",
  domains: ["olevod.com"],
  matchPageUrl: isOlevodPageUrl,
  search: searchOlevod,
  episodes: loadOlevodEpisodes,
  resolve: resolveOlevod,
  resolveKind: "api",
});
