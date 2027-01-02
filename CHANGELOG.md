# Changelog
## [0.17.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.17.0...v0.17.1) (2027-01-02)


### Bug Fixes

* distinguish test-only projects from missing build output ([#312](https://github.com/shblue21/vscode-spotbugs/issues/312)) ([1c337f7](https://github.com/shblue21/vscode-spotbugs/commit/1c337f7887cc3b9c978c2e0db295386157d87bad))
* guard suppression quick fixes after external Java source changes ([#313](https://github.com/shblue21/vscode-spotbugs/issues/313)) ([f0ce10f](https://github.com/shblue21/vscode-spotbugs/commit/f0ce10f7224e75abaf2fe8c79824b7c70fdd152e))
* preserve analysis results until a Java project is selected ([#311](https://github.com/shblue21/vscode-spotbugs/issues/311)) ([dfa07ca](https://github.com/shblue21/vscode-spotbugs/commit/dfa07ca3710615f2ce47aa7732c6637467e06275))
* propagate cancellation through analysis target discovery ([#305](https://github.com/shblue21/vscode-spotbugs/issues/305)) ([3182ae7](https://github.com/shblue21/vscode-spotbugs/commit/3182ae7d56cfa8098737a9b5a917160e06a3d9d1))


### Performance Improvements

* avoid unnecessary output scans during target resolution ([#307](https://github.com/shblue21/vscode-spotbugs/issues/307)) ([17dfa60](https://github.com/shblue21/vscode-spotbugs/commit/17dfa60b0f3658c2ec3158a108f002cf4dfad534))

## [0.17.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.16.0...v0.17.0) (2026-12-29)


### Features

* import SpotBugs settings from Eclipse projects ([#304](https://github.com/shblue21/vscode-spotbugs/issues/304)) ([c0fb607](https://github.com/shblue21/vscode-spotbugs/commit/c0fb607a794639bc6b6250f2ae39f20c823f8b92))
* **runner:** report analyzed source metadata and verified bytecode output depth ([#286](https://github.com/shblue21/vscode-spotbugs/issues/286)) ([962497f](https://github.com/shblue21/vscode-spotbugs/commit/962497f2f40b805113241cabeff2833ad160bda0))
* support project-scoped baselines in multi-root workspaces ([#294](https://github.com/shblue21/vscode-spotbugs/issues/294)) ([9adb761](https://github.com/shblue21/vscode-spotbugs/commit/9adb761807fc9a3ea115da485729c725cdb96bb1))


### Bug Fixes

* avoid linking JAR findings to conflicting local method declarations ([#298](https://github.com/shblue21/vscode-spotbugs/issues/298)) ([938b619](https://github.com/shblue21/vscode-spotbugs/commit/938b6190b9fa108dc1838aee259d24513c936123))
* check for conflicting sources beside linked external outputs ([#289](https://github.com/shblue21/vscode-spotbugs/issues/289)) ([6af58c6](https://github.com/shblue21/vscode-spotbugs/commit/6af58c644e54f7c82fef181fd97591b9bbb1c5f6))
* check for source conflicts in linked outputs containing archives ([#290](https://github.com/shblue21/vscode-spotbugs/issues/290)) ([2e69271](https://github.com/shblue21/vscode-spotbugs/commit/2e69271a024d07ea732d2f78015be96c45a63b5a))
* check multiple JAR findings before rejecting a source match ([#299](https://github.com/shblue21/vscode-spotbugs/issues/299)) ([23b21b3](https://github.com/shblue21/vscode-spotbugs/commit/23b21b37188f5a7e59dcd439a4ec060059419ac4))
* limit Java source lookup to the roots selected for analysis ([#279](https://github.com/shblue21/vscode-spotbugs/issues/279)) ([0140f50](https://github.com/shblue21/vscode-spotbugs/commit/0140f5089d40259b23109c38fe8ae450615a622a))
* preserve diagnostics for projects omitted from workspace analysis ([#297](https://github.com/shblue21/vscode-spotbugs/issues/297)) ([2200c8b](https://github.com/shblue21/vscode-spotbugs/commit/2200c8b6e08ccd7b84fe45059905eae1b74ae6b4))
* preserve diagnostics when source folder verification fails ([#291](https://github.com/shblue21/vscode-spotbugs/issues/291)) ([e5033fe](https://github.com/shblue21/vscode-spotbugs/commit/e5033fee14de369ed0abcf25fe9598857ae723fe))
* preserve the source URI for Lombok configuration in JAR method checks ([#301](https://github.com/shblue21/vscode-spotbugs/issues/301)) ([8d6460d](https://github.com/shblue21/vscode-spotbugs/commit/8d6460d48727e0421d2b5255289f24e1fdbcb5a1))
* reconcile source folder diagnostics across directory aliases ([#284](https://github.com/shblue21/vscode-spotbugs/issues/284)) ([b4f45e6](https://github.com/shblue21/vscode-spotbugs/commit/b4f45e69e2901668ab89ec8dfcafef0a44bd4cb8))
* reject JAR source matches beyond the last declared member ([#302](https://github.com/shblue21/vscode-spotbugs/issues/302)) ([f235343](https://github.com/shblue21/vscode-spotbugs/commit/f235343d1d818d29348e7019cbc7110c46300b90))
* reject JAR source matches beyond the last top-level type ([#300](https://github.com/shblue21/vscode-spotbugs/issues/300)) ([cd6dd17](https://github.com/shblue21/vscode-spotbugs/commit/cd6dd1753d5a3c062e77ab6585e4fe0fe68d8763))
* scope source conflict checks to loose class findings in mixed outputs ([#292](https://github.com/shblue21/vscode-spotbugs/issues/292)) ([2d3610e](https://github.com/shblue21/vscode-spotbugs/commit/2d3610e9095b9861baa17ddeb7866dae19f44eaf))
* scope source folder lookup to the owning Java project ([#295](https://github.com/shblue21/vscode-spotbugs/issues/295)) ([42a6414](https://github.com/shblue21/vscode-spotbugs/commit/42a641495dc70f78fcfc5f9dcca6b3dadfd50059))
* scope source lookup for unregistered bytecode folders ([#288](https://github.com/shblue21/vscode-spotbugs/issues/288)) ([bcf00c6](https://github.com/shblue21/vscode-spotbugs/commit/bcf00c6b3dc3156a689b16bde930753b72e59212))
* scope source lookup for unregistered Java folders ([#282](https://github.com/shblue21/vscode-spotbugs/issues/282)) ([7147c56](https://github.com/shblue21/vscode-spotbugs/commit/7147c5648fcf35ec5e980870bcd5bbbf467f6030)), refs [#202](https://github.com/shblue21/vscode-spotbugs/issues/202)

## [0.16.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.15.2...v0.16.0) (2026-12-23)


### Features

* add a method-level @SuppressFBWarnings Quick Fix ([#268](https://github.com/shblue21/vscode-spotbugs/issues/268)) ([6aab8a6](https://github.com/shblue21/vscode-spotbugs/commit/6aab8a6f7b7ea68dbfadda930c41fee6f82d8612))
* discover nested Maven and Gradle projects during workspace fallback ([#271](https://github.com/shblue21/vscode-spotbugs/issues/271)) ([d3b13d9](https://github.com/shblue21/vscode-spotbugs/commit/d3b13d9d0d9b856ecad456cd141a9f1fb38526af))
* explain retained diagnostics after partial workspace analysis ([#270](https://github.com/shblue21/vscode-spotbugs/issues/270)) ([34da2f0](https://github.com/shblue21/vscode-spotbugs/commit/34da2f095380c43e13b9b9ccf51ada282835b1ff))
* inspect the SpotBugs analysis environment ([#262](https://github.com/shblue21/vscode-spotbugs/issues/262)) ([56903a6](https://github.com/shblue21/vscode-spotbugs/commit/56903a6a3c09188eccee151325b760537ac8cfae)), refs [#72](https://github.com/shblue21/vscode-spotbugs/issues/72)
* open existing SpotBugs XML reports in VS Code ([#265](https://github.com/shblue21/vscode-spotbugs/issues/265)) ([4aedffb](https://github.com/shblue21/vscode-spotbugs/commit/4aedffb0c94480b3fe911b6d68c6ded6a7a799ba))
* prepare method-level SpotBugs suppression edits ([#267](https://github.com/shblue21/vscode-spotbugs/issues/267)) ([12ab41c](https://github.com/shblue21/vscode-spotbugs/commit/12ab41cc6b5c2ae6c91775294febbba881c8f018))


### Bug Fixes

* include all workspace folders in analysis fallback ([#269](https://github.com/shblue21/vscode-spotbugs/issues/269)) ([0ee3327](https://github.com/shblue21/vscode-spotbugs/commit/0ee33277bbb336292e67cf3a8bc780832379fe94))
* limit project analysis builds to the selected Java project ([#277](https://github.com/shblue21/vscode-spotbugs/issues/277)) ([3e1db77](https://github.com/shblue21/vscode-spotbugs/commit/3e1db77864ab749e0ac9466556ae3790f735829f))
* resolve standalone artifact sources across workspace folders ([#274](https://github.com/shblue21/vscode-spotbugs/issues/274)) ([ec8987e](https://github.com/shblue21/vscode-spotbugs/commit/ec8987ebe5dacf673c29e54d31a050a9419f6685))
* scope bytecode source fallback to the owning Java project ([#272](https://github.com/shblue21/vscode-spotbugs/issues/272)) ([2829186](https://github.com/shblue21/vscode-spotbugs/commit/2829186e12d8922e9211f3dae64fca284e08d459))
* scope report export defaults to the selected results ([#275](https://github.com/shblue21/vscode-spotbugs/issues/275)) ([ee8e569](https://github.com/shblue21/vscode-spotbugs/commit/ee8e569c40890b6c404f766e9b085c2cb63ebd4f))
* show the SpotBugs Explorer menu for ZIP and class files ([#264](https://github.com/shblue21/vscode-spotbugs/issues/264)) ([927ef6d](https://github.com/shblue21/vscode-spotbugs/commit/927ef6d4b367af853fe6c8df21267cb96ee96fe6)), refs [#227](https://github.com/shblue21/vscode-spotbugs/issues/227)
* verify fallback source paths before publishing diagnostics ([#273](https://github.com/shblue21/vscode-spotbugs/issues/273)) ([06a054b](https://github.com/shblue21/vscode-spotbugs/commit/06a054b1704988d00cd4bdfaeedf932a01c21fec))
* warn when project analysis misses compiled classes ([#278](https://github.com/shblue21/vscode-spotbugs/issues/278)) ([ecb48fa](https://github.com/shblue21/vscode-spotbugs/commit/ecb48fa340de30c92bebd4cdfcb87751849711ad))

## [0.15.2](https://github.com/shblue21/vscode-spotbugs/compare/v0.15.1...v0.15.2) (2026-12-18)


### Bug Fixes

* analyze Java files with differently named classes using JDT build metadata ([#247](https://github.com/shblue21/vscode-spotbugs/issues/247)) ([36df674](https://github.com/shblue21/vscode-spotbugs/commit/36df6741ff2d3dd902b2ad94ec3507a7746be0ae))
* clear the Inspector when analysis results are replaced ([#241](https://github.com/shblue21/vscode-spotbugs/issues/241)) ([f730dd2](https://github.com/shblue21/vscode-spotbugs/commit/f730dd2f83b1a7e1cc66d19c6048e7d04d6c44c0))
* distinguish empty source declarations from unavailable type information ([#252](https://github.com/shblue21/vscode-spotbugs/issues/252)) ([f79666d](https://github.com/shblue21/vscode-spotbugs/commit/f79666dfd27557ec059a10a26ba5b8d680128bc3))
* exclude test sources and test-only outputs from runtime project analysis ([#245](https://github.com/shblue21/vscode-spotbugs/issues/245)) ([2d3c14c](https://github.com/shblue21/vscode-spotbugs/commit/2d3c14cf4ff319b07fc1ee51358c81c0040a017d))
* preserve diagnostics when source folder analysis finds no class targets ([#249](https://github.com/shblue21/vscode-spotbugs/issues/249)) ([69c2f12](https://github.com/shblue21/vscode-spotbugs/commit/69c2f12dac33534a41d56f12b767a6793fcc4bfe))
* preserve verified source ownership when resolving SpotBugs findings ([#254](https://github.com/shblue21/vscode-spotbugs/issues/254)) ([21ad1b5](https://github.com/shblue21/vscode-spotbugs/commit/21ad1b5efbf9eba6119af108a202445b1b34de47))
* refresh diagnostics for successful workspace projects ([#244](https://github.com/shblue21/vscode-spotbugs/issues/244)) ([c323637](https://github.com/shblue21/vscode-spotbugs/commit/c323637b567e82afbf18368c93177afe5cb31bc4))
* refresh external source diagnostics for the analyzed project output ([#246](https://github.com/shblue21/vscode-spotbugs/issues/246)) ([2da68f1](https://github.com/shblue21/vscode-spotbugs/commit/2da68f1220f0055c143327793e3e0011d7e4562f))
* resolve linked JDT projects for unmanaged Java folders ([#248](https://github.com/shblue21/vscode-spotbugs/issues/248)) ([8d9e45a](https://github.com/shblue21/vscode-spotbugs/commit/8d9e45ae679c08ae2cbe704b5c3c47ce3cc47996))
* resolve relative settings against the single workspace folder ([#240](https://github.com/shblue21/vscode-spotbugs/issues/240)) ([8d4874d](https://github.com/shblue21/vscode-spotbugs/commit/8d4874d5023acca3cafddc3b3ea0bdf2502319f0))
* respect declared outputs when analyzing Java source folders ([#253](https://github.com/shblue21/vscode-spotbugs/issues/253)) ([a50267f](https://github.com/shblue21/vscode-spotbugs/commit/a50267f0fe42032392d83e4999a1c322062abd17))
* scope archive finding locations to their Java project ([#242](https://github.com/shblue21/vscode-spotbugs/issues/242)) ([c8ad28b](https://github.com/shblue21/vscode-spotbugs/commit/c8ad28ba2406f667a391b6e56f359ba50a10ef2e)), refs [#226](https://github.com/shblue21/vscode-spotbugs/issues/226)
* scope project artifact findings to verified runtime sources ([#243](https://github.com/shblue21/vscode-spotbugs/issues/243)) ([cf32634](https://github.com/shblue21/vscode-spotbugs/commit/cf3263457b12edd7cef8e91d0f9000e3187ac705))
* show incomplete analysis warnings in the SpotBugs results tree ([#257](https://github.com/shblue21/vscode-spotbugs/issues/257)) ([54d8763](https://github.com/shblue21/vscode-spotbugs/commit/54d8763854ff28f4ec1c8513b852fc96e6e8a421))
* surface incomplete SpotBugs analysis in HTML reports ([#255](https://github.com/shblue21/vscode-spotbugs/issues/255)) ([f0ed760](https://github.com/shblue21/vscode-spotbugs/commit/f0ed76041f3734ef302a602d14241cc2aace0d1c))
* track workspace analysis progress by project selection ([#261](https://github.com/shblue21/vscode-spotbugs/issues/261)) ([fae5636](https://github.com/shblue21/vscode-spotbugs/commit/fae56364fa9c7181010be8c459a7d4d723b036b0))
* validate analysis inputs before cancelling the current run ([#238](https://github.com/shblue21/vscode-spotbugs/issues/238)) ([b1c4a90](https://github.com/shblue21/vscode-spotbugs/commit/b1c4a900658bbcd8cb44432c107f6633f2b18884))
* verify secondary class ownership during source analysis ([#250](https://github.com/shblue21/vscode-spotbugs/issues/250)) ([8e3dd29](https://github.com/shblue21/vscode-spotbugs/commit/8e3dd29834f43d985972d1a34d61c45eb8314508))
* verify secondary classes against saved source when edits are unsaved ([#251](https://github.com/shblue21/vscode-spotbugs/issues/251)) ([364cf2b](https://github.com/shblue21/vscode-spotbugs/commit/364cf2ba935b64dcd9939fe0932fbea2affb4c71))

## [0.15.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.15.0...v0.15.1) (2026-12-14)


### Bug Fixes

* include external Java sources that share a project output directory ([#234](https://github.com/shblue21/vscode-spotbugs/issues/234)) ([e16476a](https://github.com/shblue21/vscode-spotbugs/commit/e16476a96e466814953684ce4a8f391497fbfdaf))
* refresh external source diagnostics by project ([#236](https://github.com/shblue21/vscode-spotbugs/issues/236)) ([55d4da8](https://github.com/shblue21/vscode-spotbugs/commit/55d4da82da5fb845caff795200f1d22875adc1c8))

## [0.15.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.14.1...v0.15.0) (2026-11-19)


### Features

* localize analysis notices and clarify workspace summaries ([#206](https://github.com/shblue21/vscode-spotbugs/issues/206)) ([1509193](https://github.com/shblue21/vscode-spotbugs/commit/1509193f4a431f9ed9081c8e2324804ae25fe7bb))


### Bug Fixes

* disable analysis commands in Java LightWeight mode ([#203](https://github.com/shblue21/vscode-spotbugs/issues/203)) ([279f2a4](https://github.com/shblue21/vscode-spotbugs/commit/279f2a42baf3769194f635eb32452b2256753846))
* stop using the server classpath as auxiliary classpath ([#200](https://github.com/shblue21/vscode-spotbugs/issues/200)) ([be62ca0](https://github.com/shblue21/vscode-spotbugs/commit/be62ca0fd9cfb6343bf445b57d6d01a1099393da))
* use the standard failure message for project analysis errors ([#198](https://github.com/shblue21/vscode-spotbugs/issues/198)) ([8bbf9c3](https://github.com/shblue21/vscode-spotbugs/commit/8bbf9c3a885405c34d3052ef2bc8db0cdc513872))

## [0.14.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.14.0...v0.14.1) (2026-11-09)


### Bug Fixes

* clarify analysis and suppression failure messages ([#187](https://github.com/shblue21/vscode-spotbugs/issues/187)) ([fb78bb6](https://github.com/shblue21/vscode-spotbugs/commit/fb78bb65658919c92b309d8605151c5e548b7d57))
* enable Prettier checks and format TypeScript sources ([#182](https://github.com/shblue21/vscode-spotbugs/issues/182)) ([dc6c1d4](https://github.com/shblue21/vscode-spotbugs/commit/dc6c1d4eb50af94d00aa1796a2f1dc4553cb382a))
* localize analysis cancellation messages ([#188](https://github.com/shblue21/vscode-spotbugs/issues/188)) ([9ccf3eb](https://github.com/shblue21/vscode-spotbugs/commit/9ccf3ebdcf0f07329fb5336d38d598afebe831cd))
* preserve multi-root filter and plugin path identity ([#193](https://github.com/shblue21/vscode-spotbugs/issues/193)) ([8b57c6f](https://github.com/shblue21/vscode-spotbugs/commit/8b57c6f05fbe7969f4c8f9d97d5a2b1c467b1420))
* trim plugin paths before analysis ([#196](https://github.com/shblue21/vscode-spotbugs/issues/196)) ([c5e2851](https://github.com/shblue21/vscode-spotbugs/commit/c5e2851ed42a5e51eb45be736c7003c161713dc8))

## [0.14.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.13.0...v0.14.0) (2026-10-28)


### Features

* configure core and plugin detectors ([#181](https://github.com/shblue21/vscode-spotbugs/issues/181)) ([77d4429](https://github.com/shblue21/vscode-spotbugs/commit/77d4429b05627e9b3726c58ced9cf8682ad040f8))
* inspect core and plugin detectors through shared runtime ([#177](https://github.com/shblue21/vscode-spotbugs/issues/177)) ([0c88d23](https://github.com/shblue21/vscode-spotbugs/commit/0c88d23389eaa1664009d4a38dabd470546b2c16))

## [0.13.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.12.0...v0.13.0) (2026-10-11)


### Features

* configure diagnostic severity by bug rank ([#159](https://github.com/shblue21/vscode-spotbugs/issues/159)) ([3619676](https://github.com/shblue21/vscode-spotbugs/commit/361967654c4620a5812f60e290e37b6766edf9d3))
* enable and disable configured SpotBugs plugins ([#163](https://github.com/shblue21/vscode-spotbugs/issues/163)) ([476b1fc](https://github.com/shblue21/vscode-spotbugs/commit/476b1fc5a202872c68daa84bca4b1e4d3d8db555))
* log missing classes in SpotBugs Output ([#164](https://github.com/shblue21/vscode-spotbugs/issues/164)) ([430e28d](https://github.com/shblue21/vscode-spotbugs/commit/430e28da09dc016ed365008f65a46e36a22383eb))


### Bug Fixes

* clarify diagnostic severity setting labels and order ([#162](https://github.com/shblue21/vscode-spotbugs/issues/162)) ([9a0494c](https://github.com/shblue21/vscode-spotbugs/commit/9a0494cda14cde86105febecf19a7fccdb19454b))

## [0.12.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.11.0...v0.12.0) (2026-10-04)


### Features

* add minimum confidence setting ([#155](https://github.com/shblue21/vscode-spotbugs/issues/155)) ([ac26ad7](https://github.com/shblue21/vscode-spotbugs/commit/ac26ad77eee57b67bc478fcde88b2e3778d3310e))
* support less analysis effort ([#153](https://github.com/shblue21/vscode-spotbugs/issues/153)) ([69cb443](https://github.com/shblue21/vscode-spotbugs/commit/69cb4430100d4d4431d8db67b4f8a02621772b64))

## [0.11.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.10.0...v0.11.0) (2026-09-16)


### Features

* show declared plugin rules ([#136](https://github.com/shblue21/vscode-spotbugs/issues/136)) ([812f80d](https://github.com/shblue21/vscode-spotbugs/commit/812f80d691d0ba95aff92db9f36fdf775ec41875))


### Bug Fixes

* scope source folder analysis to matching classes ([#134](https://github.com/shblue21/vscode-spotbugs/issues/134)) ([c7db567](https://github.com/shblue21/vscode-spotbugs/commit/c7db5679237efd0b0e90d01b0e899980246d7135))

## [0.10.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.9.0...v0.10.0) (2026-08-15)


### Features

* add finding suppression manager ([#113](https://github.com/shblue21/vscode-spotbugs/issues/113)) ([3495114](https://github.com/shblue21/vscode-spotbugs/commit/349511457de7829e005dcb6efd5d9d78f961816e))
* add local SpotBugs baseline generation ([#116](https://github.com/shblue21/vscode-spotbugs/issues/116)) ([b94cf36](https://github.com/shblue21/vscode-spotbugs/commit/b94cf360c8eabb0a9b330dc2495f51ea5db27ef5))


### Bug Fixes

* improve Korean localization ([95d4efa](https://github.com/shblue21/vscode-spotbugs/commit/95d4efac1402f5fda780b436151ade5031f4b56a))
* **ui:** align diagnostic underlines with non-whitespace code ([60dc743](https://github.com/shblue21/vscode-spotbugs/commit/60dc743cf7bd55f67817de471738db294ebab8b5))
* **ui:** clarify empty SpotBugs search message ([b1a4143](https://github.com/shblue21/vscode-spotbugs/commit/b1a4143f92d7e2248572cc693ce8f6d2b61e99e1))
* **ui:** handle findings without source locations ([35e8234](https://github.com/shblue21/vscode-spotbugs/commit/35e823433cea8440e475d1712e0a75f03dd911be))
* **ui:** improve source ranges for class-derived findings ([2da8446](https://github.com/shblue21/vscode-spotbugs/commit/2da84461d9427c830e2a20945ec871a1bd572b68))
* **ui:** omit missing source details from SpotBugs findings ([e302f3a](https://github.com/shblue21/vscode-spotbugs/commit/e302f3a6cde8f17fbc8bc1622ab3bfdb03496a7e))

## [0.9.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.8.1...v0.9.0) (2026-08-03)


### Features

* add SpotBugs filter view and file picker ([#111](https://github.com/shblue21/vscode-spotbugs/issues/111)) ([d021ffd](https://github.com/shblue21/vscode-spotbugs/commit/d021ffd23c40c782b76cb59762862077a5f12f34))


### Bug Fixes

* encode reserved characters in SARIF artifact URIs ([#108](https://github.com/shblue21/vscode-spotbugs/issues/108)) ([3847693](https://github.com/shblue21/vscode-spotbugs/commit/38476938d5af7735f451d8422488db9b144d67d6))

## [0.8.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.8.0...v0.8.1) (2026-07-24)


### Bug Fixes

* filter findings by full SpotBugs rule type ([#96](https://github.com/shblue21/vscode-spotbugs/issues/96)) ([e61911a](https://github.com/shblue21/vscode-spotbugs/commit/e61911a7066bb4c44601fe77f1c0afe41cd26a56))
* **java:** return envelopes for linkage errors ([#99](https://github.com/shblue21/vscode-spotbugs/issues/99)) ([9904fe7](https://github.com/shblue21/vscode-spotbugs/commit/9904fe7049b52f6813da217f348fc14b1b6c1a98))
* **ui:** hide invalid inspector line numbers ([#101](https://github.com/shblue21/vscode-spotbugs/issues/101)) ([bdb69ed](https://github.com/shblue21/vscode-spotbugs/commit/bdb69edb8e9d13cedd60773567ce7eb7294e25ca))
* use full rule type in inspector ([#102](https://github.com/shblue21/vscode-spotbugs/issues/102)) ([cf241f9](https://github.com/shblue21/vscode-spotbugs/commit/cf241f901635b8f1510893b8c006f876dbb3c2eb))

## [0.8.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.7.2...v0.8.0) (2026-07-20)


### Features

* add native-style HTML export ([#92](https://github.com/shblue21/vscode-spotbugs/issues/92)) ([2ce7bee](https://github.com/shblue21/vscode-spotbugs/commit/2ce7beea39d6acf04d28c324f69819cd6a00c695))
* export native SpotBugs SARIF reports ([#94](https://github.com/shblue21/vscode-spotbugs/issues/94)) ([d456765](https://github.com/shblue21/vscode-spotbugs/commit/d45676507c854c7887190b3f72eca23cd59e5df7))
* manage SpotBugs plugin jars from the Plugins view ([#95](https://github.com/shblue21/vscode-spotbugs/issues/95)) ([1b2cd17](https://github.com/shblue21/vscode-spotbugs/commit/1b2cd17dbb3d1b784bb75c76775e6ff0d25323c8))


### Bug Fixes

* roll back plugins after linkage errors ([9607c2f](https://github.com/shblue21/vscode-spotbugs/commit/9607c2f9a963973d021b433d82ba4bd098c819ab))
* surface incomplete SpotBugs analysis ([#93](https://github.com/shblue21/vscode-spotbugs/issues/93)) ([9e31f1b](https://github.com/shblue21/vscode-spotbugs/commit/9e31f1b5914bbd5933da382f94a7ba116c5dccdc))


### Performance Improvements

* skip missing output fallback directories ([#91](https://github.com/shblue21/vscode-spotbugs/issues/91)) ([71da103](https://github.com/shblue21/vscode-spotbugs/commit/71da1036172738a45eba208b50f9ce4fd46d0b8d))

## [0.7.2](https://github.com/shblue21/vscode-spotbugs/compare/v0.7.1...v0.7.2) (2026-07-17)


### Bug Fixes

* **analysis:** propagate workspace cancellation ([#82](https://github.com/shblue21/vscode-spotbugs/issues/82)) ([cd2339c](https://github.com/shblue21/vscode-spotbugs/commit/cd2339ca8a525ee0bbe0db118ece9d422ad8200e))
* cancel superseded analysis runs ([#89](https://github.com/shblue21/vscode-spotbugs/issues/89)) ([32cfa11](https://github.com/shblue21/vscode-spotbugs/commit/32cfa11c49a8a3326cd35f5c6f31ba54126a9a4d))
* **config:** validate rank threshold settings ([64902c0](https://github.com/shblue21/vscode-spotbugs/commit/64902c029c1b42093451052f913cd69e49f98064))
* **i18n:** localize finding filters ([#84](https://github.com/shblue21/vscode-spotbugs/issues/84)) ([69d0de2](https://github.com/shblue21/vscode-spotbugs/commit/69d0de29e85460f38c3f49b2bf57d5443abe9cb0))
* **sarif:** preserve secondary workspace paths ([#83](https://github.com/shblue21/vscode-spotbugs/issues/83)) ([23fffa0](https://github.com/shblue21/vscode-spotbugs/commit/23fffa0215aa28cdffba1212e2288487e2ad26ac))
* **test:** use correct extension test path ([f985f63](https://github.com/shblue21/vscode-spotbugs/commit/f985f63cbf7137655969de545391ffcac0401931))
* **ui:** distinguish findings with shared instance hashes ([#85](https://github.com/shblue21/vscode-spotbugs/issues/85)) ([f820bef](https://github.com/shblue21/vscode-spotbugs/commit/f820bef97808717802efdfd23ee5726ccca4551e))

## [0.7.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.7.0...v0.7.1) (2026-07-14)


### Bug Fixes

* **analysis:** prevent stale runs from overwriting results ([#80](https://github.com/shblue21/vscode-spotbugs/issues/80)) ([39d07fb](https://github.com/shblue21/vscode-spotbugs/commit/39d07fbd94175b2659910a30bcc5848a5788c7d1))
* honor exact SpotBugs rank threshold ([#77](https://github.com/shblue21/vscode-spotbugs/issues/77)) ([8022a50](https://github.com/shblue21/vscode-spotbugs/commit/8022a503e61341e94efb0c2ff580a5ca48d7eb16))
* reject unsafe source paths before file access ([#79](https://github.com/shblue21/vscode-spotbugs/issues/79)) ([6c0ce4c](https://github.com/shblue21/vscode-spotbugs/commit/6c0ce4cdfc2ef346647916ee95b4f560dbd7a72a))

## [0.7.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.6.3...v0.7.0) (2026-07-13)


### Features

* **i18n:** add localization support ([#73](https://github.com/shblue21/vscode-spotbugs/issues/73)) ([e835171](https://github.com/shblue21/vscode-spotbugs/commit/e835171977cb334e68d2b170605358449be2d27a))
* **plugins:** add inventory ([#75](https://github.com/shblue21/vscode-spotbugs/issues/75)) ([cb17a42](https://github.com/shblue21/vscode-spotbugs/commit/cb17a423d600621815e978e8eb337bb15b1c2f38))
* **plugins:** enrich inventory with metadata and counts ([#76](https://github.com/shblue21/vscode-spotbugs/issues/76)) ([f978fac](https://github.com/shblue21/vscode-spotbugs/commit/f978facbfbde38b6c6405bc84982dff83aa5beed))


### Bug Fixes

* **schema:** normalize jar pattern ([a7a49ee](https://github.com/shblue21/vscode-spotbugs/commit/a7a49ee47b01d55d9552427134e96f1a30c0f3dc))
* **views:** Collapse plugins view by default ([0795eeb](https://github.com/shblue21/vscode-spotbugs/commit/0795eeb56e8b73c538f40b8e5823bc26a1b8a31e))

## [0.6.3](https://github.com/shblue21/vscode-spotbugs/compare/v0.6.2...v0.6.3) (2026-06-17)


### Bug Fixes

* **runner:** align target archive detection ([dc5c8c1](https://github.com/shblue21/vscode-spotbugs/commit/dc5c8c1a5cad308363944f3c11b9dd4a68d9425d))
* **runner:** load configured SpotBugs plugins ([4e2cbe1](https://github.com/shblue21/vscode-spotbugs/commit/4e2cbe10e82c94e050a9a32c5a38646ba6e587a9))
* **runner:** surface SpotBugs plugin cleanup warnings ([#62](https://github.com/shblue21/vscode-spotbugs/issues/62)) ([a6234a1](https://github.com/shblue21/vscode-spotbugs/commit/a6234a14e9cea6fdc4614a35cbe0da55a49c7dd5))
* scope source analysis to mapped output roots ([#60](https://github.com/shblue21/vscode-spotbugs/issues/60)) ([6109eab](https://github.com/shblue21/vscode-spotbugs/commit/6109eab5d5bf42eb966208490f73b558141ebea0))

## [0.6.2](https://github.com/shblue21/vscode-spotbugs/compare/v0.6.1...v0.6.2) (2026-05-27)


### Bug Fixes

* publish folder analysis diagnostics for child files ([#54](https://github.com/shblue21/vscode-spotbugs/issues/54)) ([8872af8](https://github.com/shblue21/vscode-spotbugs/commit/8872af8c453810c0794e83ddf0751c3fd2a04043))
* resolve and validate SpotBugs plugin jar paths ([#56](https://github.com/shblue21/vscode-spotbugs/issues/56)) ([c7ba987](https://github.com/shblue21/vscode-spotbugs/commit/c7ba987761433c4f24f37c511f9a9c436d9a28fa))

## [0.6.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.6.0...v0.6.1) (2026-05-19)


### Bug Fixes

* **inspector:** use source navigation in inspector title toolbar ([#43](https://github.com/shblue21/vscode-spotbugs/issues/43)) ([9c4d696](https://github.com/shblue21/vscode-spotbugs/commit/9c4d6964fee0202824bf55cea458a05cb26094c2))

## [0.6.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.5.2...v0.6.0) (2026-05-14)


### Features

* reveal source on finding selection ([#39](https://github.com/shblue21/vscode-spotbugs/issues/39)) ([68c6256](https://github.com/shblue21/vscode-spotbugs/commit/68c6256c180cb1e279f94f6220ea4a8088b06c05))
* add search, group, and sort controls to results view ([#42](https://github.com/shblue21/vscode-spotbugs/issues/42)) ([5a1b3da](https://github.com/shblue21/vscode-spotbugs/commit/5a1b3da65a6e2201816cd6a52d241f4a771f0730))

## [0.5.2](https://github.com/shblue21/vscode-spotbugs/compare/v0.5.1...v0.5.2) (2026-05-08)


### Bug Fixes

* surface SpotBugs analysis failures ([#34](https://github.com/shblue21/vscode-spotbugs/issues/34)) ([72da785](https://github.com/shblue21/vscode-spotbugs/commit/72da785b1bfe820decae57cc1faeaacc5bb0e3cf))

## [0.5.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.5.0...v0.5.1) (2026-04-30)


### Bug Fixes

* **manifest:** align VS Code workspace capabilities and settings ([a5eb9b2](https://github.com/shblue21/vscode-spotbugs/commit/a5eb9b26c6ec041b613d7173c73897ec73e750c7))

## [0.5.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.4.1...v0.5.0) (2026-04-27)


### Features

* add SpotBugs inspector layout ([#29](https://github.com/shblue21/vscode-spotbugs/issues/29)) ([3623769](https://github.com/shblue21/vscode-spotbugs/commit/3623769dc89d0ba4f861dd3c1a97e2bbe498dd68))

## [0.4.1](https://github.com/shblue21/vscode-spotbugs/compare/v0.4.0...v0.4.1) (2026-04-07)


### Bug Fixes

* **runner:** Apply engine analysis settings ([#26](https://github.com/shblue21/vscode-spotbugs/issues/26)) ([6bebb80](https://github.com/shblue21/vscode-spotbugs/commit/6bebb807187715ce422902e49a3db28f6314d84f))

## [0.4.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.3.0...v0.4.0) (2026-04-06)


### Features

* **classpath:** split analysis classpath roles and add extra aux support ([#21](https://github.com/shblue21/vscode-spotbugs/issues/21)) ([3bec0bb](https://github.com/shblue21/vscode-spotbugs/commit/3bec0bb66826a1c3a12c77683d4a21337054b4b9))


### Bug Fixes

* suppress degraded-success notices for terminal workspace failures ([#25](https://github.com/shblue21/vscode-spotbugs/issues/25)) ([51092aa](https://github.com/shblue21/vscode-spotbugs/commit/51092aadfcb86f7271859f2c69bc8992dfe88e5e))

## [0.3.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.2.0...v0.3.0) (2026-03-18)


### Features

* add local SpotBugs HTML detail panel for findings ([1a57807](https://github.com/shblue21/vscode-spotbugs/commit/1a57807445f36b3710b5be36ddd718036ddf4ad1))
* add query-based filtering for cached SpotBugs tree results ([07f222b](https://github.com/shblue21/vscode-spotbugs/commit/07f222bf962c1850271f1fb4ccea0f434b3b61c2))
* add query-based filtering for cached SpotBugs tree results ([8957da1](https://github.com/shblue21/vscode-spotbugs/commit/8957da17eaa83323b4e18ec1de4b8451b94fe747))
* **filters:** match full SpotBugs type & preserve Windows paths ([a206c21](https://github.com/shblue21/vscode-spotbugs/commit/a206c215f227265a62c678aad24b7cd29d7138a5))


### Bug Fixes

* **codeql:** replace ad-hoc HTML sanitizer with allowlist sanitizer ([5cd2139](https://github.com/shblue21/vscode-spotbugs/commit/5cd2139156d823759315b2e63544d86444dfaeb0))

## [0.2.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.1.0...v0.2.0) (2026-03-13)


### Features

* add client-side filters to the SpotBugs tree view ([d582003](https://github.com/shblue21/vscode-spotbugs/commit/d58200360bb1d960ae1209afb1ddf1ea28da7fe9))
* add client-side filters to the SpotBugs tree view ([67e818f](https://github.com/shblue21/vscode-spotbugs/commit/67e818f8f34a83a28867823fb4289195d3ef6a2e))
* Add SpotBugs rule docs quick fix for diagnostics ([0ce8061](https://github.com/shblue21/vscode-spotbugs/commit/0ce8061d0cf19905ee742a6abbf4252ab03ce7d0))
* Add SpotBugs rule docs quick fix for diagnostics ([1ff3d46](https://github.com/shblue21/vscode-spotbugs/commit/1ff3d460bfca011b364fb1156e44071d137c1598))
* align SARIF export with native SpotBugs metadata ([3b79f27](https://github.com/shblue21/vscode-spotbugs/commit/3b79f27efa1f5c8af80f460f1d1afdbd0c1a2776))
* align SARIF export with native SpotBugs metadata ([5c9b8a6](https://github.com/shblue21/vscode-spotbugs/commit/5c9b8a6798c66993352caff0e6f4b750c6f02dcd))

## [0.1.0](https://github.com/shblue21/vscode-spotbugs/compare/v0.0.14...v0.1.0) (2026-03-05)


### Features

* add SpotBugs filter settings and structured filter-file errors ([99b7bef](https://github.com/shblue21/vscode-spotbugs/commit/99b7bef150b99ac7a3723aa2bfeccf7b33b4a41d))
* **command:** Add invocation context ([a79c1df](https://github.com/shblue21/vscode-spotbugs/commit/a79c1df64230b25b2752d67d8f605a9a198b6d54))
* **core:** Introduce new SpotBugs filter path settings in protocol and schema ([9213336](https://github.com/shblue21/vscode-spotbugs/commit/92133363283c86cf0ab493fd9cbfca029b7b0713))
* **filters:** validate filter files ([8f40a09](https://github.com/shblue21/vscode-spotbugs/commit/8f40a097341a894dc99e277082f972bca68d2910))

## [v0.0.14] - 2026-02-10

- Split analysis pipeline layers (orchestration/workspace/lsp) and unify Bug model
- Introduce Finding domain model and centralize JDT LS gateway
- Normalize Finding domain and analysis/LSP plumbing
- Bump version

## [v0.0.13] - 2026-01-12

- Skip analysis when no compiled classes are available
- Bump version
- Update ES target and dev dependencies
- Bump version

## [v0.0.11] - 2026-01-04

- Updates settings documentation
- Standardize analysis response and resolve fullPath in backend BREAKING
-   fix: enable folder analysis and improve empty-result guidance
- Add extension and Java check workflows
- Merge pull request #4 from shblue21/dependabot/npm_and_yarn/npm_and_yarn-bdc76aff73
- Bump version

## [v0.0.10] - 2025-10-30

- Adds SARIF export and diagnostics
- Introduce CommandAction interface and AbstractCommandAction base
- Implement RunAnalysisAction for SpotBugs analysis command
- Update DelegateCommandHandler to use CommandAction system and remove CommandFacade
- Makes config optional
- Renames argument access methods
- Bump version

## [v0.0.9] - 2025-10-10

- Adds diagnostic support
- Removes copy finding as SARIF feature
- Updates GitHub Actions versions
- Removes hover provider
- Adds reset results command
- Bump version to 0.0.9 (release)

## [v0.0.8] - 2025-10-08

- Adds bug report template
- Centralizes analysis logic
- Improves workspace analysis flow
- Adds SARIF export feature
- Bump version to 0.0.8 (release)

## [v0.0.7] - 2025-09-21

- Remove svg badge
- Bump version to 0.0.7 (release)

## [v0.0.6] - 2025-09-21

- Add version and commit badage (readme)
- Improves builder encapsulation
- Update to Executor naming convention
- Adds SpotBugs analysis enhancements,  (analysis)
- Remove logger.show call
- Bump version to 0.0.6 (release)

## [v0.0.5] - 2025-09-12

- Reduce notificion popup message during workspace analysis
- Update vscode extension category and package
- Remove unused config class
- Update actions/checkout v5
- Bump version to 0.0.5 (release)

## [v0.0.4] - 2025-09-03

- Lower VS Code engine requirement to 1.85.0
- Bump version to 0.0.4 (release)

## [v0.0.3] - 2025-09-03

- Separate vscode language server command
- Bump version to 0.0.3 (release)

## [v0.0.2] - 2025-09-03

- Remove unused azure devops pipeline
- Adds SpotBugs demo image
- Removes explanation of plugin workings
- Bump version to 0.0.2 (release)

## [v0.0.1] - 2025-09-01

- Initial commit
- VSCode Spotbugs initializing, and change to repository public
- Adds initial README
- Configures release workflows
