import { createLocalTools, type LocalToolsContext } from '@wecle/ari-tools-local';
import type { WebToolsContext } from '@wecle/ari-tools-web';

export type TuiContext = LocalToolsContext & WebToolsContext;
export const builtinTuiTools = createLocalTools({ bashExposure: 'always' });
