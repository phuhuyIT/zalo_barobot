# Zalo Barobot - Project Architecture & Technical Overview

A containerized, dual-process automation system designed for military squad duty scheduling and Facebook content sharing verification via Zalo.

---

## 1. System Topology & Dual-Process Architecture

The system executes as a **single container hosting two isolated Node.js processes and a Python computer-vision daemon**, supervised by an internal process supervisor.

```mermaid
flowchart TD
    subgraph Host["Railway / Docker Container"]
        SUP["Supervisor Process<br/>src/supervisor.ts"]
        
        subgraph P1["Process 1: Official Bot (Node.js) :3000"]
            IDX["Express Server & Webhook Handler<br/>src/index.ts"]
            SCHED["Cron Schedulers<br/>src/channels/scheduler.ts"]
            CORE["Schedule Engine<br/>src/core/sendSchedule.ts"]
            PATROL["Patrol Service<br/>src/patrol/service.ts"]
            EXT["External Duty Service<br/>src/externalDuty/service.ts"]
            WEB["Web Dashboard API<br/>src/channels/web.ts"]
        end

        subgraph P2["Process 2: Taskproof Worker (Node.js) :3001 (127.0.0.1)"]
            WRK["zca-js Client & Runtime<br/>src/taskproof/worker/runtime.ts"]
            INGEST["Proof Ingest & Group Listener<br/>src/taskproof/worker/proofIngest.ts"]
            REMIND["Native @mention Reminders<br/>src/taskproof/worker/reminders.ts"]
            PY["SIFT Python Daemon<br/>demo/match-pipeline/score_cli.py"]
        end

        subgraph Storage["Persistent Volume (/data)"]
            DB[("SQLite DB (WAL)<br/>/data/app.db")]
            SESS["Zalo Session<br/>/data/zca-session.json"]
            PROOFS["Proof Images<br/>/data/proofs/"]
        end
    end

    subgraph External["External Services & Clients"]
        GS["Google Sheets API<br/>(Duty Rosters)"]
        ZOFF["Zalo Bot Platform API<br/>(Official Webhook & REST)"]
        ZACC["Zalo Personal Protocol<br/>(zca-js Listener / Mentions)"]
        ADMIN["Admin / Manager Browser"]
    end

    SUP -->|"Spawns & Monitors"| IDX
    SUP -->|"Spawns & Monitors"| WRK
    IDX <-->|"Internal HTTP & Signed URL"| WRK
    WRK <-->|"stdin / stdout IPC"| PY

    IDX <--> DB
    WRK <--> DB
    WRK --> SESS
    WRK --> PROOFS

    GS -->|"Read / Write Sheets"| CORE
    EXT -->|"Update Cells"| GS
    CORE -->|"REST API / Webhook"| ZOFF
    IDX <-->|"Incoming Webhooks"| ZOFF
    WRK <-->|"Reverse-Engineered WS/HTTP"| ZACC
    ADMIN -->|"HTTPS :3000 (Basic Auth)"| WEB
```

---

## 2. Subsystem Functional Breakdown

```mermaid
flowchart LR
    subgraph Triggers["Trigger Inputs"]
        CRON["Cron Schedules<br/>• 19:30 Culi Night<br/>• 20:00 Squad 2<br/>• 21:00 Patrol"]
        CHAT["Zalo Webhook<br/>• /gui (Resend)<br/>• /task (Assign task)<br/>• tuantra (Patrol)<br/>• a2 ca1 (Swap shift)"]
        DASH["Web Dashboard<br/>• Manual triggers<br/>• Runtime config<br/>• QR Login"]
    end

    subgraph CoreEngine["Barobot Subsystems"]
        M1["Duty & Schedule Engine<br/>src/sheets/ & src/core/"]
        M2["Patrol Reporting<br/>src/patrol/"]
        M3["External Duty Swap<br/>src/externalDuty/"]
        M4["Task Proof Verification<br/>src/taskproof/"]
    end

    subgraph Destinations["Destinations"]
        ZG["Zalo Group Chats<br/>(Formatted messages)"]
        ZA["Admin 1-1 Chat<br/>(Alerts & Report JPEGs)"]
        GSR["Google Sheet Tab<br/>(Direct cell writes)"]
    end

    CRON --> M1
    CHAT --> M1 & M2 & M3 & M4
    DASH --> M1 & M4

    M1 --> ZG
    M2 --> ZG & ZA
    M3 --> ZG & GSR
    M4 --> ZG & ZA
```

---

## 3. Core Workflows

### 3.1 Flow 1: Automated Duty Schedule Dispatch

Handles automatic extraction, formatting, message rotation, and delivery from Google Sheets.

```mermaid
sequenceDiagram
    autonumber
    actor Cron as node-cron / Webhook /gui
    participant Core as sendSchedule (src/core/)
    participant Sheets as Google Sheets API
    participant Format as Formatter Layer
    participant Store as SQLite (/data/app.db)
    participant Zalo as Zalo Bot Platform

    Cron->>Core: Trigger send (scheduleKey)
    Core->>Store: Read runtime config overrides
    Core->>Sheets: Fetch sheet tab data
    Sheets-->>Core: Raw cell grid
    Core->>Core: Parse shifts (two_row_merged / single_row)
    Core->>Format: Build formatted Vietnamese message
    Format-->>Core: Formatted text
    Core->>Store: Get last_message_id for (scheduleKey, chatId)
    opt Old message exists
        Core->>Zalo: deleteMessage(last_message_id) [Best-effort F4]
    end
    Core->>Zalo: sendMessage(chatId, messageText)
    Zalo-->>Core: { message_id }
    Core->>Store: UPSERT last_message & INSERT send_history
```

---

### 3.2 Flow 2: Content Sharing Task Proof Verification

Collects user screenshots, verifies them using SIFT feature matching against a reference image, manages native `@mention` reminders, and delivers a completion photo collage to Admin.

```mermaid
sequenceDiagram
    autonumber
    actor Manager as Group Manager
    actor Member as Group Member
    participant Bot as Official Bot (:3000)
    participant Worker as Worker (:3001)
    participant SIFT as Python SIFT Engine
    participant Store as SQLite DB
    actor Admin as Admin (1-1 Chat)

    Manager->>Bot: /task [FB_URL] Caption: [text] SoLuong: [N] HanChot: [time]
    Bot->>Store: Create task record (status: collecting)
    Bot->>Worker: POST /ensure-listening
    Worker->>Worker: Ensure zca-js is logged in & listening to group

    Member->>Worker: Sends screenshot into group
    Worker->>Store: Check deduplication (processed_messages)
    Worker->>SIFT: Pipe query image Buffer & sample reference
    SIFT-->>Worker: Match Decision (PASS / REVIEW / FAIL)
    alt Result == PASS
        Worker->>Store: INSERT submission (proof saved to /data/proofs)
        opt Quota reached (count >= N)
            Worker->>Bot: POST /task-completed
            Bot->>Store: Generate JPEG report with proof composite
            Bot->>Admin: sendPhoto(report_composite_jpeg)
            Bot->>Store: UPDATE task status = 'completed'
        end
    end

    opt Scheduled or manual /nhac
        Manager->>Bot: /nhac [task_code]
        Bot->>Worker: POST /remind
        Worker->>Worker: Compute unsubmitted members
        Worker->>Member: Send group reminder with native @mentions
    end
```

---

### 3.3 Flow 3: Interactive Shift Swap & Patrol Commands

Enables conversational shift reallocation and patrol reporting via group chats, updating Google Sheets directly.

```mermaid
sequenceDiagram
    autonumber
    actor Leader as Squad Leader / Editor
    participant Hook as Webhook (:3000)
    participant Patrol as Patrol Service
    participant Ext as External Duty Service
    participant Sheet as Google Sheets
    participant Zalo as Zalo Client

    alt Patrol command: tuantra [name1] [name2]
        Leader->>Hook: tuantra Van An
        Hook->>Patrol: handlePatrolCommand()
        Patrol->>Patrol: Resolve member names / aliases
        Patrol->>Sheet: Merge with main patrol shifts
        Patrol->>Leader: Confirm patrol assignment in chat
    else Shift Swap: a2 ca1 [name]
        Leader->>Hook: a2 ca1 Hung
        Hook->>Ext: handleDoiCommand()
        Ext->>Sheet: Locate date & shift column in sheet
        Ext->>Leader: Reply confirmation prompt ("Đúng/Không?")
        Leader->>Hook: Đúng
        Hook->>Ext: Confirm change
        Ext->>Sheet: updateSheetCell(new_name)
        Ext->>Zalo: Trigger resend updated schedule to squad group
    end
```

---

## 4. Data Architecture & Entity Relationships

The system shares a single SQLite database (`/data/app.db`) operating in **WAL mode** with busy timeouts.

```mermaid
erDiagram
    last_message {
        string schedule_key PK
        string chat_id PK
        string message_id
        string sent_date
        string updated_at
    }

    runtime_config {
        string config_key PK
        string sheet_tab_gate_duty
        string auto_send_time
        int enabled
        int send_next_day
        string recipients
    }

    send_history {
        int id PK
        string schedule_key
        string recipient_key
        string chat_id
        string status
        string error_detail
        string sent_at
        string message_id
    }

    recipients {
        string key PK
        string display_name
        string chat_id
        string created_at
        string updated_at
    }

    tasks {
        string id PK
        string short_code UK
        string official_chat_id
        string zca_group_id
        string report_group_id
        string link
        string reference_text
        int required_count
        int deadline
        string status
        int created_at
        int reminded_at
        int remind_count
        int reported_at
        string sample_stored_path
    }

    submissions {
        string id PK
        string task_id FK
        string uid_from
        string display_name
        string image_url
        string stored_path
        real match_score
        int created_at
        string proof_origin
    }

    group_id_map {
        string official_chat_id PK
        string zca_group_id UK
        string display_name
        int linked_at
        string linked_by_uid
    }

    group_members_cache {
        string zca_group_id PK
        string user_id PK
        string display_name
        int updated_at
    }

    patrol_daily_status {
        int id PK
        string date
        string site_key
        string group_id
        string sender_id
        int submitted
        int has_patrol
        string selected_members
        string shifts
        string status
    }

    tasks ||--o{ submissions : "collects"
    group_id_map ||--o{ tasks : "maps IDs"
```

---

## 5. Deployment & Runtime Environment

```mermaid
flowchart TB
    subgraph Container["Railway Deployment (Single Container)"]
        direction TB
        subgraph Ports["Network Interfaces"]
            P3000["Port 3000 (Public)<br/>Official Bot HTTP & Webhook"]
            P3001["Port 3001 (127.0.0.1 Internal)<br/>Taskproof Worker HTTP"]
        end

        subgraph Processes["Process Lifecycle"]
            SUPV["supervisor.js<br/>PID 1 Master"]
            BOT["node dist/index.js<br/>Essential Service"]
            WRK["node dist/taskproof/worker/index.js<br/>On-Demand Worker"]
            CV["python3 score_cli.py --serve<br/>SIFT Daemon"]
        end

        subgraph Volume["Mounted Volume (/data)"]
            V1["/data/app.db (SQLite WAL)"]
            V2["/data/zca-session.json"]
            V3["/data/proofs/"]
            V4["/data/webhook.log"]
        end
        
        SUPV --> BOT
        SUPV --> WRK
        WRK --> CV
        BOT --> V1
        BOT --> V4
        WRK --> V1
        WRK --> V2
        WRK --> V3
    end
```
