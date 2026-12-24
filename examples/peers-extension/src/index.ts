import { fileStore, localRuntime, peers } from "operon-agents-peers";

export default peers(host => ({
  runtime: localRuntime(),
  store: fileStore(host.dataDir!),
  teammates: { member: { title: "teammate", description: "Works on a request independently" } },
}));
