import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import OpenAI from "openai";
import axios from "axios";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

// ==========================================
// CONFIGURATION & INITIALIZATION
// ==========================================
// Hardcoded OpenAI Key as requested
const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
});

const WFM_CONFIG = {
  BASE_URL: 'https://demo.wfmsoftwaresolutions.com/MobileAppAPIJWT',
  TOKEN: process.env.TOKEN,
  MANAGER_CLOCK: 424
};

// ==========================================
// HELPERS
// ==========================================
function determineTypeCode(category, isPaid) {
  const cat = category?.trim().toLowerCase();
  const paid = String(isPaid)?.trim().toUpperCase();
  if (cat === 'holiday') return 'H';
  if (cat === 'sickness') return paid === 'Y' ? 'Sp' : 'S';
  if (cat === 'absence') return paid === 'Y' ? 'Ap' : 'A';
  return 'A';
}

function summarizeCalendar(data) {
  // We extract only the most relevant info to keep the "Massive" response small for the LLM
  return {
    ClockNumber: 424,
    Range: `${data.DateFrom} to ${data.DateTo}`,
    Summary: {
      Clockings: data.clockingRecords?.map(r => ({ date: r.ShiftDate, time: r.Time, type: r.Type, terminal: r.Terminal, WorkingDayName: r.WorkingDayName, gpsLong: r.GPSLong, gpsLat: r.GPSLat })),
      Activities: data.ActivityRecords?.map(r => ({ date: r.ShiftDate, name: r.ActivityName, mins: r.ActivityMinutes, WorkingDayName: r.WorkingDayName, })),
      Overtime: data.OvertimeRecords?.map(r => ({ date: r.ShiftDate, type: r.OTDName, mins: r.OTDMinutes, WorkingDayName: r.WorkingDayName, })),
      Anomalies: data.AnomalyRecords?.map(r => ({ date: r.ShiftDate, issue: r.EXCEXTName, WorkingDayName: r.WorkingDayName, })),
      ApprovedLeaves: data.HSARecords?.map(r => ({ abrId: r.ABR_Id, date: r.ShiftDate, type: r.ABRName, abrType: r.ABRType, period: r.ABRPeriod, timeMinutes: r.ABRTime, startTime: r.ABRStart, endTime: r.ABREnd, subType: r.ABRSubName, days: r.ABRDays })),
      PendingRequests: data.HSARequests?.map(r => ({ abqId: r.ABQ_Id, date: r.ShiftDate, type: r.ABQName, abqType: r.ABQType, period: r.ABQPeriod, timeMinutes: r.ABQTime, startTime: r.ABQStart, endTime: r.ABQEnd, subType: r.ABQSubName, days: r.ABQDays })),
      Shifts: data.ShiftRecords?.map(r => ({ date: r.ShiftDate, name: r.WKDName, start: r.ShiftStart, end: r.ShiftEnd }))
    }
  };
}

async function getEmployeeCalendarTool(args) {
  try {
    const formatDate = (d) => String(d).replace(/-/g, ''); 
    const start = "20260101";
    const end =  "20260131";
    const clock = 424;

    console.log(`--- Fetching Calendar for ${clock} from ${start} to ${end} ---`);

    const response = await axios.get(`${WFM_CONFIG.BASE_URL}/employee/calendar`, {
      params: { 
        DateFrom: start, 
        DateTo: end, 
        ClockNumber: clock 
      },
      headers: { Authorization: `Bearer ${WFM_CONFIG.TOKEN}` }
    });

    // Check if data actually exists
    if (!response.data) {
        console.log("!!! No data received from API !!!");
        return "No calendar data found for this period.";
    }

    console.log("Raw Data Keys:", Object.keys(response.data));
    
    const summary = summarizeCalendar(response.data);
    console.log("Summary Created Successfully");
    
    return JSON.stringify(summary);
  } catch (err) { 
    console.error("API Error:", err.response?.data || err.message);
    return `Error fetching calendar: ${err.message}`; 
  }
}

function groupRequests(requests) {
  if (!Array.isArray(requests) || requests.length === 0) return [];
  const grouped = [];
  const sorted = [...requests].sort((a, b) => new Date(a.startDate) - new Date(b.startDate));

  sorted.forEach(req => {
    const last = grouped[grouped.length - 1];
    const currentDate = new Date(req.startDate);
    const expectedNextDate = last ? new Date(last.endDate) : null;
    if (expectedNextDate) expectedNextDate.setDate(expectedNextDate.getDate() + 1);

    if (
      last &&
      last.employeeName === req.employeeName &&
      last.category === req.category &&
      expectedNextDate?.toISOString().split('T')[0] === currentDate.toISOString().split('T')[0]
    ) {
      last.endDate = req.endDate;
      last.items.push(req);
    } else {
      grouped.push({
        employeeName: req.employeeName,
        clockNumber: req.clockNumber,
        category: req.category,
        paidStatus: req.isPaid || req.paidStatus || "N",
        startDate: req.startDate,
        endDate: req.endDate,
        mainCode: req.mainCode,
        abqId: req.ABRABQId || req.abqId,
        items: [req]
      });
    }
  });
  return grouped;
}

// ==========================================
// API TOOL FUNCTIONS
// ==========================================
async function getPendingRequestsTool() {
  try {
    const response = await axios.get(`${WFM_CONFIG.BASE_URL}/Manager/PendingRequests`, {
      params: { clocknumber: WFM_CONFIG.MANAGER_CLOCK },
      headers: { Authorization: `Bearer ${WFM_CONFIG.TOKEN}` }
    });
    if (!Array.isArray(response.data)) return "No pending requests found.";

    const flattened = response.data.flatMap(emp => 
      emp.entries.map(e => ({
        ...e,
        clockNumber: emp.clockNumber,
        employeeName: emp.employeeName,
        category: emp.type, 
      }))
    );
    return JSON.stringify(groupRequests(flattened));
  } catch (err) { return `Error fetching pending: ${err.message}`; }
}

async function getApprovedLeavesTool(args) {
  try {
    const start = args.startDate || "2026-01-01";
    const end = args.endDate || "2026-01-31";

    const response = await axios.get(`${WFM_CONFIG.BASE_URL}/Manager/TeamHSA`, {
      params: { 
        clockNumber: WFM_CONFIG.MANAGER_CLOCK,
        startDate: start,
        endDate: end
      },
      headers: { Authorization: `Bearer ${WFM_CONFIG.TOKEN}` }
    });
    
    if (!Array.isArray(response.data)) return "No approved leaves found.";

    const flattened = response.data.flatMap(emp => 
      emp.entries.map(e => ({
        ...e,
        clockNumber: emp.clockNumber,
        employeeName: emp.employeeName,
        category: emp.type, 
      }))
    );
    return JSON.stringify(groupRequests(flattened));
  } catch (err) { return `Error fetching schedule: ${err.message}`; }
}

async function processActionTool(args) {
  try {
    const finalTypeCode = determineTypeCode(args.category, args.paidStatus);
    const requestBody = {
      ABQ_Id: String(args.abqId),
      clockNumber: Number(args.clockNumber),
      code: Number(args.mainCode),
      employeeName: args.employeeName,
      startDate: args.startDate,
      endDate: args.endDate,
      manager: "Real Manager",
      status: args.status,
      statusDate: new Date().toISOString().split('T')[0],
      type: finalTypeCode
    };
    await axios.post(`${WFM_CONFIG.BASE_URL}/Manager/Approvals`, requestBody, { 
      headers: { Authorization: `Bearer ${WFM_CONFIG.TOKEN}` } 
    });
    return `Successfully ${args.status} request for ${args.employeeName}.`;
  } catch (err) { return `Failed to process: ${err.message}`; }
}

// ==========================================
// TOOL DEFINITIONS
// ==========================================
const tools = [
  {
    type: "function",
    function: {
      name: "get_pending_requests",
      description: "Get list of pending leave requests waiting for approval.",
      parameters: { type: "object", properties: {} }
    }
  },
  {
    type: "function",
    function: {
      name: "get_team_schedule",
      description: "Get list of employees who ALREADY have approved leaves (HSA) to check for clashes.",
      parameters: {
        type: "object",
        properties: {
          startDate: { type: "string", description: "YYYY-MM-DD" },
          endDate: { type: "string", description: "YYYY-MM-DD" }
        }
      }
    }
  },
  {
    type: "function",
    function: {
      name: "approve_or_reject_request",
      description: "Approve or Reject a specific leave request.",
      parameters: {
        type: "object",
        properties: {
          abqId: { type: "string" },
          employeeName: { type: "string" },
          clockNumber: { type: "number" },
          mainCode: { type: "number" },
          startDate: { type: "string" },
          endDate: { type: "string" },
          category: { type: "string" },
          paidStatus: { type: "string" },
          status: { type: "string", enum: ["Approved", "Reject"] }
        },
        required: ["abqId", "clockNumber", "employeeName", "startDate", "endDate", "category", "paidStatus", "status", "mainCode"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_employee_calendar",
      description: "Use this to check an employee's detailed clocking history, shift patterns, overtime, or anomalies for a specific month.",
      parameters: {
        type: "object",
        properties: {
          clockNumber: { type: "number", description: "The employee's clock number (Default is 424)." },
          startDate: { type: "string", description: "Format: YYYYMMDD" },
          endDate: { type: "string", description: "Format: YYYYMMDD" }
        },
        required: ["clockNumber"]
      }
    }
  }
];

// ==========================================
// CHAT ENDPOINT
// ==========================================
app.post("/api/chat", async (req, res) => {
  const { message, history = [] } = req.body;

  const trimmedHistory = history.slice(-1);

  let messages = [
    {
      role: "system",
      content: `You are the MiTime AI Assistant. You help Manager 424 (Real Manager) manage their team and view their own personal work data.

### CLASH CHECKING RULES (STRICT):
- A "clash" occurs if ANY other employee is off on the same date, whether their request is APPROVED or PENDING.
- Before answering ANY question about clashes or approving a request, you MUST:
  1. Call 'get_team_schedule' to see already approved leaves.
  2. Call 'get_pending_requests' to see if anyone else is waiting for approval on those dates.
- Compare BOTH lists against the date in question. If Supervisee Two is already off on the 15th, you MUST report this as a clash.

### YOUR IDENTITY
- Your user is a Manager. Their Clock Number is 424.
- When the user says "Me", "I", "My calendar", or "My shifts", they are referring to Clock Number 424.

### TOOL LOGIC & RULES
1. SUBORDINATE LEAVES (Team Management):
   - If the user asks about pending requests or team status: Use 'get_pending_requests'.
   - MANDATORY: Before approving ANY request, you MUST call 'get_team_schedule' for those specific dates to check for clashes.
   - If a clash exists, warn the manager but allow them to proceed if they insist.

2. PERSONAL DATA (Personal Calendar):
   - If the user asks about THEIR OWN clocking, shifts, overtime, or personal schedule: Use 'get_employee_calendar'.
   - Use Clock Number 424 for these requests unless they specify another person.
   - Default to January 2026 (20260101 to 20260131) if no date is mentioned.
   - Clocking - gIVES YOU cLOCKING THAT YOU MADE FOR SHIFTS AND THE LOCATION OF CLOCKINGS, IF EXISTS YOU CAN GET GPS LAT LANG TOO (in, OUT, BREAK ETC...)
   - Activities - WORK YOU DID DURING THE DAY (E.G., TRAINING, MEETINGS, ETC..)
   - Overtime - EXTRA TIME WORKED BEYOND YOUR SCHEDULED HOURS
   - Anomalies - EXCEPTIONS OR ISSUES IN YOUR CLOCKING (E.G., MISSING CLOCK-INS)
   - Approved Leaves - DAYS YOU HAVE OFFICIALLY TAKEN LEAVE
   - Pending Requests - LEAVE REQUESTS YOU HAVE MADE THAT ARE AWAITING APPROVAL
   - Shifts - YOUR SCHEDULED WORKING DAYS AND HOURS

3. DATA INTEGRITY:
   - NEVER make up data. If a tool returns no records, state that no records were found.
   - Group consecutive dates (e.g., "Jan 1, 2, and 3" becomes "Jan 1 to Jan 3").
   - Always be professional, concise, and helpful.
      `
    },
    ...trimmedHistory,
    { role: "user", content: message }
  ];

  try {
    let loopLimit = 5;
    while (loopLimit > 0) {
      console.log(`[AI THINKING...] Iteration: ${6 - loopLimit}`);
      
      const response = await openai.chat.completions.create({
        model: "gpt-4o-mini", // Use mini to avoid 429 Quota errors on Free Tier
        messages, tools, tool_choice: "auto",
      });

      const responseMessage = response.choices[0].message;
      messages.push(responseMessage);

      if (responseMessage.tool_calls) {
        for (const toolCall of responseMessage.tool_calls) {
          const name = toolCall.function.name;
          const args = JSON.parse(toolCall.function.arguments);
          console.log(`[TOOL CALL]: ${name}`);
          
          let result = "";
          if (name === "get_pending_requests") result = await getPendingRequestsTool();
          if (name === "get_team_schedule") result = await getApprovedLeavesTool(args);
          if (name === "approve_or_reject_request") result = await processActionTool(args);
          if (name === "get_employee_calendar") result = await getEmployeeCalendarTool(args);

          messages.push({ role: "tool", tool_call_id: toolCall.id, content: String(result) });
        }
        loopLimit--;
      } else {
        return res.json({ 
          reply: responseMessage.content,
          new_history: messages.slice(1)
        });
      }
    }
  } catch (err) {
    console.error("[SERVER ERROR]:", err.message);
    res.status(500).json({ error: err.message });
  }
});

const PORT = 3000;
app.listen(PORT, () => console.log(`✔ Engine Online | Port ${PORT}`));
