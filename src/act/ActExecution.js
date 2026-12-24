/**
 * @fileoverview Coordinator composing run-scoped Act execution and policy methods.
 * @module actExecution
 */
import { ActCheckpointMethods } from './ActCheckpoint.js';
import { ActPageContextMethods } from './ActPageContext.js';
import { ActPolicyGateMethods } from './ActPolicyGate.js';
import { ActWebMcpMethods } from './ActWebMcpExecution.js';
import { ActPageExecutionMethods } from './ActPageExecution.js';
import { ActTabExecutionMethods } from './ActTabExecution.js';
import { ActPromptMethods } from './ActPromptExecution.js';
const EXECUTION_METHOD_MODULES = [
  ActCheckpointMethods,
  ActPageContextMethods,
  ActPolicyGateMethods,
  ActWebMcpMethods,
  ActPageExecutionMethods,
  ActTabExecutionMethods,
  ActPromptMethods,
];
export class ActExecutionMethods {}
for (const Methods of EXECUTION_METHOD_MODULES) {
  const descriptors = Object.getOwnPropertyDescriptors(Methods.prototype);
  delete descriptors.constructor;
  Object.defineProperties(ActExecutionMethods.prototype, descriptors);
}
// prettier-ignore
export function installActExecutionMethods(target) {
  for (const name of Object.getOwnPropertyNames(ActExecutionMethods.prototype)) {
    if (name === 'constructor') continue;
    Object.defineProperty(target.prototype, name, Object.getOwnPropertyDescriptor(ActExecutionMethods.prototype, name));
  }
}
