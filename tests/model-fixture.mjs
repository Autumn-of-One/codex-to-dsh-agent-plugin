export const choice = { provider:'magpie', model:'fixture', reasoningEffort:'medium' };
export const llm = {
  listProviders: () => [{id:choice.provider}],
  listModels: () => [{id:choice.model,name:'Fixture'}],
  isModelInCatalog: (provider, model) => provider === choice.provider && model === choice.model,
  resolveModelInfo: () => ({reasoning:{efforts:['low','medium','high'].map(id => ({id}))}}),
  resolveCallConfig: config => config,
};
export function resolveAgent(id) {
  let selected;
  return {agent:{id,status:'idle',session:{requestHeader:()=>null},model:{select(c){selected=c;},current:()=>selected}}};
}
