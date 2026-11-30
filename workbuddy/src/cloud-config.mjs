import {validateConfig} from './adapter.mjs';

export function cloudConfig(env) {
  return validateConfig({
    version:1,
    endpoint:env.FINANCE_WORKBUDDY_ENDPOINT,
    clientId:'workbuddy',
    clientToken:env.FINANCE_WORKBUDDY_CLIENT_TOKEN,
    sitesToken:env.FINANCE_WORKBUDDY_SITES_TOKEN,
    allowedRoots:JSON.parse(env.FINANCE_WORKBUDDY_ALLOWED_ROOTS??'[]'),
  });
}
