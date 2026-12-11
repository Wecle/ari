import { createLocalTools, type LocalToolsContext } from '@wecle/ari-tools-local';

export type TuiContext = LocalToolsContext;
export const builtinTuiTools = createLocalTools({ bashExposure: 'always' });
