# 大安金普頓員工刷卡系統 — 實作計畫

## 需求範圍

建立一個可在手機與桌面瀏覽器使用的員工刷卡網頁。員工以員工編號與密碼登入，第一版預設密碼為八個 0；登入後可執行上班刷卡與下班刷卡，系統顯示並記錄員工編號、姓名、部門、職稱、刷卡類型與刷卡時間。管理者可登入獨立後台，維護員工、查看與篩選全體刷卡資料、匯出資料，並設定公司固定公網 IP。正式 IP 尚未輸入前，系統以測試模式運作，讓介面可以先行調校。

## 實作決策

- 前端採用 React + TypeScript + Vite，先使用瀏覽器端 demo store 讓預覽可立即操作。
- Supabase 整合以 `src/lib/supabase.ts` 和 `supabase/functions/clock-in` 保留清楚邊界；正式連線需要後續提供 Supabase URL、Anon Key 及資料庫 migration 後再接通。
- 所有正式刷卡的 IP 與時間必須由後端取得；前端不傳入可信任的 IP 或時間。
- 正式模式由 Edge Function 查詢允許的公網 IP；IP 尚未設定時顯示測試模式，不阻擋預覽。
- 前端路由以單頁狀態切換完成，包含登入、員工刷卡、管理者儀表板與設定頁，先讓使用者調整操作流程。

## 專案結構

- `src/App.tsx`：整合登入、員工與管理者頁面狀態。
- `src/components/`：登入表單、員工刷卡卡片、管理者資料表與側邊導覽。
- `src/lib/demoStore.ts`：可替換的測試資料層與 CSV 匯出。
- `src/lib/supabase.ts`：Supabase client 入口，尚未設定環境變數時不阻擋 demo 預覽。
- `supabase/functions/clock-in/`：正式刷卡 API 的伺服器端骨架。
- `public/manus-routes.json`：預覽路由宣告。

## 設計方向

候選方向：

1. **旅店前台紙本感**（0.07）：米白底、深墨綠、銅色細節，讓內部工具有溫度但仍清楚。
2. **極簡工務看板**（0.06）：冷白底、藍灰與高對比狀態色，偏效率與資訊密度。
3. **深色夜班模式**（0.04）：深靛色背景、琥珀高亮，適合夜間快速刷卡。

選用：旅店前台紙本感。

- **Design Movement**：現代旅店前台與高級內部作業台的混合風格。
- **Core Principles**：一眼知道目前狀態、重要動作有明確重量、資料表低干擾、手機操作優先。
- **Color Philosophy**：米白與暖灰作為紙本底色，深墨綠建立品牌穩定感，銅色只用於主要 CTA 與重點標籤，紅色只表示拒絕或異常。
- **Layout Paradigm**：左側窄邊導覽搭配不對稱主內容，手機版導覽收合成頂部列；不使用大面積置中卡片堆疊。
- **Signature Elements**：細銅線、紙張紋理感的邊框、時間狀態徽章。
- **Interaction Philosophy**：每次操作都回饋清楚的成功或失敗原因，刷卡主按鈕保持固定且容易拇指觸及。
- **Animation**：頁面切換使用 180ms 淡入與輕微上移；成功刷卡使用短暫銅色光暈；不使用干擾性循環動畫。
- **Typography System**：標題使用 Noto Serif TC，內文與數字使用 Noto Sans TC；以 12/14/16/24/36 的階層控制資訊節奏。
- **Brand Essence**：給大安金普頓團隊的清楚、可信、少一步操作的出勤入口；個性是穩定、親切、俐落。
- **Brand Voice**：標題直接說明目前狀態；操作文字使用「上班刷卡」「下班刷卡」「儲存設定」，不用模糊的通用 CTA。
- **Wordmark & Logo**：本版先保留文字標題與銅色短線，後續再替換成正式 Logo。
- **Signature Brand Color**：深墨綠 `#173B36`。

## 2026-11-15 共用公告擴充（沿用原視覺）

實際系統已改為 Supabase Auth/PostgreSQL 與 Netlify Functions，不再以本機測試資料為正式資料來源。公告沿用既有員工首頁與管理總覽區塊，移除早安／午安等依時段問候；獨立 `src/components/AnnouncementPanel.tsx` 呈現及編輯，由 `src/lib/cloudStore.ts` 呼叫 Netlify 後端，再以 Supabase 單筆 `staff_announcement` 儲存。沿用既有15秒可見頁輪詢同步，不另新增長期背景服務。

公告採文字或最多5條條列模式，總Unicode字元200字（換行不計），前端、後端及DB三層驗證。僅啟用的Admin、HR、IT可儲存，其他角色只看。DB的server-only交易函式鎖定公告版本並記錄必要稽核，避免兩位管理者覆蓋彼此修改；不改既有刷卡、密碼、IP白名單或部門資料。


## 2026-11-16 補登紀錄與資料表排序擴充

管理者補登出勤以既有伺服器固定的 `user_agent='管理者補登'`（或舊資料 `status='manual'`）作內部來源判斷，不把 user_agent 傳給前端。畫面來源網路留白，不顯示「未限制 IP」或「人工補登」，也不把它誤寫成公司網路驗證成功；無須修改既有補登資料或重跑 SQL。員工與部門管理只增加本地排序控制，依目前授權資料排序，不讀未儲存草稿、不寫入或重排資料庫。


### 公告入口易用性補充

除總覽及個人刷卡頁顯示公告外，管理選單需提供專用「公告設定」入口，Admin／HR／IT 可編輯，部門主管唯讀；所有管理角色均可快速找到。公告資料表尚未套用時應清楚說明需要資料庫設定，不影響登入與刷卡。員工與部門表格需以文字說明表頭可點擊排序，並顯示升降冪提示。


## 2026-11-17 本人自助修改密碼

使用既有 Supabase Auth 與 Netlify `/api/attendance` 安全 API，不新增資料表或前端管理員權限。所有登入角色從個人帳號頁進入；送出目前密碼、新密碼與確認密碼後，由伺服器從已驗證 Bearer token 對應的 `profiles.id` 固定目標，透過 Supabase Auth 驗證目前密碼，再只更新該本人 Auth 密碼。新密碼以 Unicode 字元數計至少 8 字元，可使用英文字母、數字與符號；密碼內容不記錄到稽核欄位或日誌。Admin 代重設維持 Admin-only，並與自助變更一致採至少 8 字元。

## 2026-11-25 個人刷卡姓名標題

沿用既有個人刷卡頁與導覽版面，標題直接取自目前登入者的 `Employee.name`，顯示「姓名的刷卡」（例如員工 240428 的 `Tony.Chou的刷卡`），不硬編碼特定員工或使用其他員工的姓名。一般員工與 Admin／HR／IT／部門主管的個人刷卡入口採相同格式；不改公告、密碼、刷卡 API 或資料權限。

## 2026-12-04 低用量事件同步（使用者已批准）

正式架構維持 React / Netlify Functions / Supabase Auth 與 PostgreSQL。取消15秒完整歷史輪詢。每次登入與5分鐘前景補同步只載入授權目錄、公告、網路狀態、今天範圍內出勤與本人最近紀錄；完整出勤歷史在查詢／匯出頁按需讀取。Admin原有完整控制與下載權限保留，HR/IT看授權全公司範圍、部門主管固定自己的部門，一般員工只看與下载本人。

新增server-only `attendance_sync_state` RPC，依重新驗證的profiles角色回傳分區版本與授權topic；不相信前端聲稱的角色或topic。新增版本資料表與交易內triggers，為員工／部門／全域資料更新各自版本；純 metadata 更新不查出勤資料。沒有任何變更則只回傳版本與確認時間；profile/部門scope改變必須清空舊資料並重新載入，防止角色降權後殘留跨部門快照。

本人打卡以Netlify確認寫入成功為準，回覆剛儲存的可信紀錄後當下更新本人裝置；顯示明確成功訊息並保留同班別再刷。後續同步失败必须显示「已儲存至雲端，不需要重刷」，不回報寫入失敗。網路恢復、分頁切回與Realtime重新連線立即補同步，背景頁不定時讀取，前景每5分鐘完整核對；失連顯示最後成功同步時間。事件短時間合併，登入／登出／切換帳號用generation與UUID避免舊請求套回新帳號。

Supabase Realtime 改以 `public.attendance_sync_versions` 的 Postgres Changes 傳送 scope／版本計數，表格 RLS 只允許啟用帳號讀取本人、部門或全域授權 topic；不含姓名、員編、IP、打卡紀錄或日期時間，收到變更後仍由 Netlify 重新驗證並讀取授權 patch。profile/部門 scope 改變必須清空舊資料並重新載入，避免降權後殘留跨部門快照。

新增 `netlify/lib/sync-api.mjs` 集中版本、限定日期讀取與map；`supabase/migrations/006_event_sync.sql` 增補版本表、RLS、publication 與資料異動 triggers，不覆蓋既有出勤／員工／密碼／網路。`src/lib/cloudSync.ts` 負責具型別協定與Realtime排程；查詢／匯出保留TXT的台北時間、員編補10位、F1/F2，下載前以最新授權資料而非快照產生。正式唯讀檢查發現 `realtime.messages` 由 Supabase 管理角色持有，SQL Editor 的 `postgres` 無權建立 private Broadcast policies；原 migration 已交易回滾。修正版不再觸碰該 managed table，改用由 `postgres` 擁有的 `supabase_realtime` publication。未套用修正版前，不宣稱事件同步或240點已生效；實際點數仍需完整帳期驗證。
