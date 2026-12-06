import { requireOptionalNativeModule } from "expo";

import type { IrohModule } from "./irohModule";

export const irohModule = requireOptionalNativeModule<IrohModule>("T3Iroh");
