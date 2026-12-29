import { Model,FindOptions,Op,WhereOptions  ,Sequelize ,CreationAttributes,Includeable } from "sequelize";
import jwt from "jsonwebtoken";
import { User, Category, SubCategory, Meeting } from "../../config/dbConnection";
import { JWT_SECRET } from "../../config/env";
import { promises } from "dns";
import { Mode } from "fs";
import axios from "axios";

interface FindOneWithIncludeParams {
  baseModel: any; // typeof Model works but is tricky for TS generics
  id: number | string;
  include: Includeable[];
  primaryKeyField?: string;
}
interface FindAllWithIncludeParams {
  baseModel: any;
  include?: Includeable[];
  where?: any;
  limit?: number;
  offset?: number;
  order?: any;
}

// Find by email (Sequelize version)
export const FindByEmail = async (model:any, email: string) => {
  try {
    return await model.findOne({ where: { email } }); // ✅ correct Sequelize syntax
  } catch (error) {
    console.error("Error in FindByEmail:", error);
    throw error;
  }
};

// "  Neha@Example.com " → "neha@example.com": spaces anywhere are typing
// mistakes and e-mail addresses are case-insensitive.
export const normalizeLoginEmail = (email: unknown): string =>
  String(email ?? "").replace(/\s+/g, "").toLowerCase();

// Tenant-scoped email lookup — same email can exist in different tenant trees.
// Matches case-insensitively and ignores spaces (login, forgot password and
// the registration duplicate checks all go through here).
export const FindByEmailInTenant = async (
  model: any,
  email: string,
  tenantId: number | null
): Promise<any> => {
  try {
    const emailMatch = Sequelize.where(Sequelize.fn("lower", Sequelize.col("email")), normalizeLoginEmail(email));
    if (tenantId === null || tenantId === undefined) {
      // super_admin / user (tenant root) — global uniqueness
      return await model.findOne({ where: emailMatch });
    }
    return await model.findOne({ where: { [Op.and]: [emailMatch, { tenantId }] } });
  } catch (error) {
    console.error("Error in FindByEmailInTenant:", error);
    throw error;
  }
};


export const findByRole = async(model:any, role: string)=>{
  try{
    return await model.findOne({ where: { role } });
  }catch(error){
    throw error;
  }
}


export const FindByField = async (
  model: any,
  fieldName: string,
  fieldValue: string,
  id:""
  
): Promise<any> => {
  try {
    // Normalize value: lowercase + remove spaces
    const normalizedValue = fieldValue.replace(/\s+/g, "").toLowerCase();

    return await model.findOne({
      // where: Sequelize.where(
      //   Sequelize.fn(
      //     "REPLACE",
      //     Sequelize.fn("LOWER", Sequelize.col(fieldName)),
      //     " ",
      //     ""
      //   ),
      //   normalizedValue
      // ),
       where: {
        [Op.and]: [
          Sequelize.where(
            Sequelize.fn(
              "REPLACE",
              Sequelize.fn("LOWER", Sequelize.col(fieldName)),
              " ",
              ""
            ),
            normalizedValue
          ),
          { adminId: id }
        ]
      }
    });
  } catch (error) {
    console.error(`Error in FindByFieldNormalized (${fieldName}):`, error);
    throw error;
  }
};



export const FindByPhone = async(model:any,phone:any)=>{
  try{
    return await model.findOne({where:{phone}})
  }catch(err){
    return err
  }
}
export const FindByPhone2 = async(model:any,data:any)=>{
  try{
    return await model.findOne({where:{phoneNumber:data}})
  }catch(err){
    return err
  }
}
// Create JWT token
// export const CreateToken = (userId: string,role:string): string => {
//   return jwt.sign({ userId,role }, process.env.JWT_SECRET || "secret", {
//     expiresIn: "1d",
//   });
// };

// channel ("web" | "mobile") is stamped as the "ch" claim — punch-in/out uses it
// to enforce users.attendanceAccess (modules/shared/attendanceAccess.ts). Optional, so
// callers that don't pass it behave exactly as before.
// device (mobile login only) is stamped as "did"/"dn"/"dt" so the device
// gate (modules/attendanceSecurity/deviceGate.ts) knows which phone a
// request comes from, even on routes whose body carries no deviceId.
export const CreateToken = (
  userId: string,
  role: string,
  companyId?: string | number | null,
  channel?: "web" | "mobile",
  device?: { deviceId?: string | null; deviceName?: string | null; deviceType?: string | null } | null
) => {
  const payload: any = { userId, role };
  if (companyId) payload.companyId = Number(companyId);
  if (channel) payload.ch = channel;
  if (device?.deviceId) {
    payload.did = String(device.deviceId).slice(0, 255);
    if (device.deviceName) payload.dn = String(device.deviceName).slice(0, 100);
    if (device.deviceType) payload.dt = String(device.deviceType).slice(0, 50);
  }

  const accessToken = jwt.sign(
    { ...payload, type: "access" },
    JWT_SECRET,
    { expiresIn: "30d" } // short-lived
  );

  const refreshToken = jwt.sign(
    { ...payload, type: "refresh" },
    JWT_SECRET,
    { expiresIn: "60d" } // long-lived
  );

  return { accessToken, refreshToken };
};

// crate data 
export const CreateData = async <T extends Model>(
  model: { create(values?: CreationAttributes<T>): Promise<T> },
  data: CreationAttributes<T>
): Promise<T> => {
  try {
    return await model.create(data);
  } catch (error) {
    console.error("Error in CreateData:", error);
    throw new Error("Failed to create data");
  }
};
interface LeadCreationAttributes {
  name: string;
  email: string;
  phone: string;
  company: string;
  company_id?: number[] | null;
  category_id?: number | null;
  sub_category_id?: number | null;
}

export const CreateData2 = async <T extends Model>(
  model: { create(values?: LeadCreationAttributes): Promise<T> },
  data: LeadCreationAttributes
): Promise<T> => {
  try {
    return await model.create(data);
  } catch (error) {
    console.error("Error in CreateData:", error);
    throw new Error("Failed to create data");
  }
};


// get post 

export const GetPost = async(model:any,data:any)=>{
  try{
    const item = await model.findAll()
    return item
  }catch(error){
    return  error
  }
}



export const getAllList = async (model: any, data: any = {}, searchFields: string[] = []) => {
  try {
    const { page = 1, limit = 10, date, search, ...filters } = data;
    const whereConditions: any = { ...filters };
    if (date) {
      whereConditions.date = date; 
    }
    // 🔍 Add search functionality
    if (search && searchFields.length > 0) {
      whereConditions[Op.or] = searchFields.map((field) => ({
        [field]: { [Op.like]: `%${search}%` }, // Or Op.iLike if Postgres
      }));
    }
    const offset = (Number(page) - 1) * Number(limit);
    const { count, rows } = await model.findAndCountAll({
      where: whereConditions,
      limit: Number(limit),
      offset,
    });

   if (rows.length === 0) {
  throw new Error("Company does not exist");
}

    return {
      success: true,
      data: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        totalRecords: count,
        totalPages: Math.ceil(count / Number(limit)),
      },
    };
  } catch (error) {
    console.error("Database Error:", error);
    throw error;
  }
};




export const getAllList3 = async (
  model: any,
  data: any = {},
  searchFields: string[] = [],
  include: any[] = []
) => {
  try {
    const { page = 1, limit = 10, date, search, ...filters } = data;

    const whereConditions: any = {};

    // Only keep actual filters, not pagination values
    Object.keys(filters).forEach((key) => {
      if (filters[key] !== undefined && filters[key] !== "") {
        whereConditions[key] = filters[key];
      }
    });

    if (date) {
      whereConditions.date = date;
    }

    if (search && searchFields.length > 0) {
      whereConditions[Op.or] = searchFields.map((field) => ({
        [field]: { [Op.iRegexp]: `^${search}` },
      }));
    }

    const offset = (Number(page) - 1) * Number(limit);

    const  rows  = await model.findAll({
      where: whereConditions,
      include,
      limit: Number(limit),
      offset,
      order: [["createdAt", "DESC"]],
    });


    let count  = rows.length

    return {
      success: true,
      data: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        totalRecords: count,
        totalPages: Math.ceil(count / Number(limit)),
      },
    };
  } catch (error) {
    console.error("Database Error:", error);
    throw error;
  }
};



export const getAllList2 = async (
  model: any,
  data: any = {},
  searchFields: string[] = [],
  extraOptions: any = {}
) => {
  try {
    const { page = 1, limit = 10,search, ...filters } = data;
    const offset = (Number(page) - 1) * Number(limit);

    const whereConditions: any = { ...filters };
    // 🔍 Add search functionality
    if (search && searchFields.length > 0) {
      whereConditions[Op.or] = searchFields.map((field) => ({
        [field]: { [Op.like]: `%${search}%` }, // Or Op.iLike if Postgres
      }));
    }

    const result = await model.findAndCountAll({
      where: whereConditions,
      limit: Number(limit),
      offset,
      include: extraOptions.include || [], // ✅ allow associations
      order: [["createdAt", "DESC"]],
       distinct: true, // ✅ ensures unique lead IDs in count
    });
    let count = result.count

    return {
      data: result.rows,
      pagination: {
        total: result.count,
        page: Number(page),
        limit: Number(limit),
        totalRecords: count,
        totalPages: Math.ceil(count / Number(limit)),
      },
    };
  } catch (error) {
    console.error("Error in getAllList:", error);
    throw error;
  }
};



export const DeleteItembyId = async (model: any, id: number,userId?:number): Promise<number> => {
  try {
    const deletedCount = await model.destroy({
      where: { id }
    });
    return deletedCount;
  } catch (error) {
    throw error;
  }
};

export const getById = async (
  model: any,
  id: number,
  user_id?: number // optional parameter
): Promise<Model | null> => {
  try {
    let result;

    if (user_id) {
      // ✅ When user_id is provided → use `findOne` with both conditions
      result = await model.findOne({
        where: { id, user_id },
      });
    } else {
      // ✅ When only id is provided → use `findByPk`
      result = await model.findByPk(id);
    }

    return result;
  } catch (error) {
    console.error("Get By ID Error:", error);
    throw error;
  }
};


export const Update = async (
  model: any,
  id: number,
  data: object
): Promise<[number, Model[]]> => {
  try {
    return await model.update(data, {
      where: { id }
    });
  } catch (error) {
    throw error;
  }
};



export const Pipeline = async (
  model: any,
  data: any
): Promise<{
  totalCount: number;
  totalPages: number;
  rows: any[];
}> => {
  try {
    const page = +data.page || 1;
    const limit = +data.limit || 10;
    const offset = (page - 1) * limit;

    const where: any = {};

    // Always filter by user_id if present
    if (data.user_id) {
      where.user_id = data.user_id;
    }

    // Optional search filters
    if (data.search) {
      where[Op.or] = [
        { company_name: { [Op.iLike]: `%${data.search}%` } },
        { company_email: { [Op.iLike]: `%${data.search}%` } },
      ];
    }

    // Optional status filter
    if (data.status) {
      where.status = data.status;
    }

    // Optional state filter (future)
    if (data.state) {
      where.state = data.state;
    }

    // Optional city filter (future)
    if (data.city) {
      where.city = data.city;
    }

    const { count, rows } = await model.findAndCountAll({
      where,
      offset,
      limit,
      order: [["createdAt", "DESC"]],
    });

    const totalPages = Math.ceil(count / limit);

    return {
      totalCount: count,
      totalPages,
      rows,
    };
  } catch (err) {
    console.error("Pipeline error:", err);
    return {
      totalCount: 0,
      totalPages: 0,
      rows: [],
    };
  }
};


export const findByOTP = async (model: any, data: any): Promise<any> => {
  try {
    const item = await model.findOne({
      where: { otp: data.otp }  // ✅ Add `where` if using Sequelize
    });

    return item;  // Will return null if not found
  } catch (error) {
    throw error;  // Let caller handle the error properly
  }
};

export const UpdateData = async <T extends Model>(
  model: any,
  id: number | string,
  data: Partial<any>
): Promise<T | null> => {
  try {
    const [affectedRows] = await model.update(data, {
      where: { id },
    });

    if (affectedRows === 0) {
      return null; // No record updated
    }

    return await model.findByPk(id);
  } catch (error) {
    console.error("Error in Update:", error);
    throw new Error("Failed to update data");
  }
};

export const updateByCondition = async (
  model: any,
  condition: WhereOptions,
  data: Record<string, any>
): Promise<[number, Model[]]> => {
  try {
    return await model.update(data, {
      where: condition
    });
  } catch (error) {
    console.error("Update Error:", error);
    throw error;
  }
};

export const findOneWithInclude = async ({
  baseModel,
  id,
  include,
  primaryKeyField = "id",
}: FindOneWithIncludeParams) => {
  return await baseModel.findOne({
    where: { [primaryKeyField]: id },
    include,
  });
};

export const findAllWithInclude = async ({
  baseModel,
  include = [],
  where = {},
  limit,
  offset,
  order,
}: FindAllWithIncludeParams) => {
  return await baseModel.findAll({
    where,
    include,
    limit,
    offset,
    order,
  });
};

export const deleteByCondition = async (baseModel: any, condition: any) => {
  return await baseModel.destroy({
    where: condition,
  });
};


export const findOneByCondition = async (
  model: any,
  condition: WhereOptions
): Promise<Model | null> => {
  try {
    return await model.findOne({ where: condition });
  } catch (error) {
    console.error("Find One Error:", error);
    throw error;
  }
};


export const getCategory = async (
  Model: any,
  data: {
    page?: number;
    limit?: number;
    search?: string;
    category_id?: number;
  },
  id = "",
  login = ""
): Promise<{
  rows: any[];
  totalItems: number;
  currentPage: number;
  totalPages: number;
  limit: number;
}> => {
  try {
    const { page = 1, limit = 10, search = "", category_id } = data;

    // ✅ Pagination calculation
    const pageNum = Number(page);
    const limitNum = Math.min(Number(limit), 50); // safety limit
    const offset = (pageNum - 1) * limitNum;

    // -------------------------
    // MAIN WHERE
    // -------------------------
    const where: any = {};

    // 🔍 Search (case-insensitive)
    // FIX: searched `name`, which isn't a column on categories (it's
    // category_name) — every search failed with a DB error, which the
    // Inventory page showed as "Failed to load inventory".
    if (search) {
      where.category_name = {
        [Op.iLike]: `%${search}%`,
      };
    }

    // 👤 User filter
    if (id) {
      where.user_id = id;
    }

    // Filter categories by the admin who created them
    if (login) {
      where.adminId = login;
    }

    // -------------------------
    // INCLUDE CATEGORY FILTER
    // -------------------------
    const include: any[] = [];

    if (category_id) {
      include.push({
        model: Category,
        as: "categories",
        where: {
          id: Number(category_id),
          [Op.or]: [
            { adminId: login },
            { managerId: login },
          ],
        },
        through: { attributes: [] },
      });
    }

    // Each category's sub-item ids, so the Inventory page can show per-row
    // and total sub-item counts (it always showed 0 — nothing was loaded).
    // Additive field; ids only, the full sub-items still come from
    // /getsubcategory/:id.
    include.push({
      model: SubCategory,
      as: "subCategories",
      // + price and stock so the Inventory table can show a price range and an
      // out-of-stock count per category (additive, same query).
      attributes: ["id", "amount", "trackStock", "stockQuantity", "itemType"],
      required: false,
    });

    // -------------------------
    // FETCH DATA + COUNT
    // -------------------------
    const { rows, count } = await Model.findAndCountAll({
      where,
      include: include.length ? include : undefined,
      limit: limitNum,
      offset,
      order: [["createdAt", "DESC"]],
      distinct: true, // important when using include
    });

    // -------------------------
    // RESPONSE
    // -------------------------
    return {
      rows,
      totalItems: count,
      currentPage: pageNum,
      totalPages: Math.ceil(count / limitNum),
      limit: limitNum,
    };

  } catch (error) {
    throw error;
  }
};


export const withuserlogin = async (
  model: any,
  id: any,
  data: any = {},
  searchFields: string[] = [],
  include: any[] = []
) => {
  try {
    // FIX: `limit` defaulted to 10 unconditionally. The only caller of this
    // helper is the attendance list, which the mobile app drives as a MONTH
    // CALENDAR (?month=&year=) — so a normal employee with ~22-26 attendance
    // days silently got only the 10 most recent, and the rest of their
    // calendar rendered blank. When a specific month is requested and the
    // caller didn't ask for an explicit page size, return the whole month
    // (31 covers the longest month). An explicit ?limit= is still honoured.
    const { page = 1, limit: rawLimit, month, year, search, ...filters } = data;
    const requestedLimit =
      rawLimit === undefined || rawLimit === null || rawLimit === "" ? null : Number(rawLimit);
    const limit =
      requestedLimit !== null && Number.isFinite(requestedLimit) && requestedLimit > 0
        ? requestedLimit
        : month && year
        ? 31
        : 10;

    const whereConditions: any = {};

    if (id) {
      whereConditions.employee_id = id;
    }

    // Normal filters
    Object.keys(filters).forEach((key) => {
      if (filters[key] !== undefined && filters[key] !== "") {
        whereConditions[key] = filters[key];
      }
    });

    // Month filter — `date` here is Attendance.date, a DATEONLY column.
    // FIX (round 1, incomplete): was `new Date(year, month-1, 1)` /
    // `new Date(year, month, 0, ...)` — the multi-arg constructor interprets
    // day-1/day-0 midnight as the server's OS-local time, not IST.
    // FIX (round 2, this pass): the round-1 fix built the boundaries via
    // parseISTTime() into real Date *instants* and compared those directly
    // against the DATEONLY column — but Sequelize stringifies a Date value
    // for a DATEONLY column via `moment(date).format("YYYY-MM-DD")`
    // (dialects/abstract/data-types.js DATEONLY#_stringify), and plain
    // `moment(aDate)` reads that Date's wall-clock fields in the server
    // PROCESS's OS-local timezone — not IST — reintroducing the exact same
    // OS-timezone bug one layer down inside the ORM (verified: on a server
    // with TZ=UTC, the IST-midnight instant for the 1st of the month
    // stringifies to the *previous* day). A DATEONLY column has no time
    // component at all, so there's no instant to build in the first place —
    // compare it directly against plain "YYYY-MM-DD" strings instead, same
    // convention already used correctly for this same column in
    // reports.repository.ts's findScopedAttendance.
    if (month && year) {
      const mm = String(month).padStart(2, "0");
      const startDateStr = `${year}-${mm}-01`;
      const lastDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
      const endDateStr = `${year}-${mm}-${String(lastDay).padStart(2, "0")}`;

      whereConditions.date = {
        [Op.between]: [startDateStr, endDateStr],
      };
    }

    // Search
    if (search && searchFields.length > 0) {
      whereConditions[Op.or] = searchFields.map((field) => ({
        [field]: { [Op.iRegexp]: `^${search}` },
      }));
    }

    const offset = (Number(page) - 1) * Number(limit);

    // FIX: was findAll + `count = rows.length` — that counts only the rows on
    // the CURRENT page, so totalRecords could never exceed `limit` and
    // totalPages was always 1. A client paginating on that metadata could
    // never discover, let alone reach, page 2. findAndCountAll returns the
    // true total for the same where-clause. `distinct: true` keeps the count
    // correct if a caller ever passes a hasMany include (would otherwise
    // count one row per joined child).
    const { rows, count } = await model.findAndCountAll({
      where: whereConditions,
      include,
      limit: Number(limit),
      offset,
      order: [["createdAt", "DESC"]],
      distinct: true,
    });

    return {
      success: true,
      data: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        totalRecords: count,
        totalPages: Math.ceil(count / Number(limit)),
      },
    };
  } catch (error) {
    console.error("Database Error:", error);
    throw error;
  }
};

export const getAllListCategory = async (model: any, data: any = {}, searchFields: string[] = []) => {
  try {
    const { page = 1, limit = 100, date, search, ...filters } = data;
    const whereConditions: any = { ...filters };
    if (date) {
      whereConditions.date = date; 
    }
    // 🔍 Add search functionality
    if (search && searchFields.length > 0) {
      whereConditions[Op.or] = searchFields.map((field) => ({
        [field]: { [Op.like]: `%${search}%` }, // Or Op.iLike if Postgres
      }));
    }
    const offset = (Number(page) - 1) * Number(limit);
    const { count, rows } = await model.findAndCountAll({
      where: whereConditions,
       include: [
    {
      model: SubCategory,
      as: "subCategories",
      required: false
    }
  ],
      limit: Number(limit),
      offset,
    });

   if (rows.length === 0) {
  throw new Error("Company does not exist");
}

    return {
      success: true,
      data: rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        totalRecords: count,
        totalPages: Math.ceil(count / Number(limit)),
      },
    };
  } catch (error) {
    console.error("Database Error:", error);
    throw error;
  }
};
export const getAllSubordinateIds = async (userId: number): Promise<number[]> => {
  let rootId = userId;
  let currentId = userId;

  // 1. Climb UP to find the highest 'admin' or 'manager' (Company Root)
  // This ensures we capture the entire company tree starting from the top.
  while (true) {
    const userWithCreators = await User.findByPk(currentId, {
      include: [
        {
          model: User,
          as: "creators",
          attributes: ["id", "role"],
          through: { attributes: [] },
        },
      ],
    }) as any;

    if (!userWithCreators) break;
    const creator = userWithCreators.creators?.[0];
    if (!creator) break;

    // If we hit a super_admin, we stop climbing and keep the previous valid root
    if (creator.role === "super_admin") {
      break;
    }

    // Update rootId to the creator if they are an admin or manager
    if (["admin", "manager"].includes(creator.role)) {
      rootId = creator.id;
    }

    // Move up to the next level
    currentId = creator.id;
  }

  // 2. Fetch all subordinates DOWN from the rootId (Full hierarchy)
  let teamUserIds: number[] = [];
  
  // Check if root itself is not super_admin
  const rootUser = await User.findByPk(rootId);
  if (rootUser && rootUser.role !== "super_admin") {
    teamUserIds.push(rootId);
  }

  let queue: number[] = [rootId];
  let processedIds = new Set<number>([rootId]);

  while (queue.length > 0) {
    const pid = queue.shift()!;
    const userWithCreated = await User.findByPk(pid, {
      include: [
        {
          model: User,
          as: "createdUsers",
          attributes: ["id", "role"],
          through: { attributes: [] },
        },
      ],
    }) as any;

    if (userWithCreated?.createdUsers) {
      for (const child of userWithCreated.createdUsers) {
        if (!processedIds.has(child.id)) {
          processedIds.add(child.id);
          // Only include manager, employee, admin etc. but NOT super_admin
          if (child.role !== "super_admin") {
            teamUserIds.push(child.id);
            queue.push(child.id);
          }
        }
      }
    }

    // Fallback: also pick up users linked via the direct createdBy FK column
    // (covers users created before the junction table was populated, or whose
    // junction-table row is missing for any other reason).
    const childrenByCreatedBy = await User.findAll({
      where: { createdBy: pid, role: { [Op.ne]: "super_admin" } },
      attributes: ["id", "role"],
    }) as any[];

    for (const child of childrenByCreatedBy) {
      if (!processedIds.has(child.id)) {
        processedIds.add(child.id);
        teamUserIds.push(child.id);
        queue.push(child.id);
      }
    }
  }

  return teamUserIds;
};




export const getDistance = async (
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  meetingId?: number
): Promise<{ meters: number; km: number; display: string }> => {
  try {
    console.log("========== DISTANCE CALCULATION START ==========");
    console.log("Meeting ID:", meetingId);
    console.log("Origin:", {
      latitude: lat1,
      longitude: lng1,
    });
    console.log("Destination:", {
      latitude: lat2,
      longitude: lng2,
    });

    const url = "https://maps.googleapis.com/maps/api/distancematrix/json";

    const response = await axios.get(url, {
      params: {
        origins: `${lat1},${lng1}`,
        destinations: `${lat2},${lng2}`,
        key: process.env.GOOGLE_MAP_API_KEY,
      },
    });

    console.log(
      "Google Distance Matrix Response:",
      JSON.stringify(response.data, null, 2)
    );

    const data = response.data;

    if (
      data.status === "OK" &&
      data.rows?.[0]?.elements?.[0]?.status === "OK"
    ) {
      const distanceInMeters = data.rows[0].elements[0].distance.value;
      const distanceInKm = Number((distanceInMeters / 1000).toFixed(3));

      const display =
        distanceInMeters < 1000
          ? `${distanceInMeters} m`
          : `${distanceInKm} km`;

      console.log("Distance Found:", {
        meters: distanceInMeters,
        km: distanceInKm,
        display,
      });

      if (distanceInMeters >= 1 && meetingId) {
        await Meeting.update(
          { legDistance: display },
          { where: { id: meetingId } }
        );

        console.log(
          `Meeting ${meetingId} updated with distance: ${display}`
        );
      }

      console.log("=========== DISTANCE CALCULATION END ===========");

      return {
        meters: distanceInMeters,
        km: distanceInKm,
        display,
      };
    }

    console.log("Distance Matrix Status Failed:", {
      apiStatus: data.status,
      elementStatus: data.rows?.[0]?.elements?.[0]?.status,
      fullResponse: data,
    });

    return { meters: 0, km: 0, display: "0 m" };
  } catch (error: any) {
    console.error("Distance API Error:");
    console.error("Message:", error?.message);
    console.error("Response:", error?.response?.data);
    console.error("Stack:", error?.stack);

    return { meters: 0, km: 0, display: "0 m" };
  }
};



// export const getDistance = async (
//   lat1: number,
//   lng1: number,
//   lat2: number,
//   lng2: number,
//   meetingId?: number
// ): Promise<{ meters: number; km: number; display: string }> => {
//   try {
//     const url = "https://maps.googleapis.com/maps/api/distancematrix/json";

//     const response = await axios.get(url, {
//       params: {
//         origins: `${lat1},${lng1}`,
//         destinations: `${lat2},${lng2}`,
//         key: process.env.GOOGLE_MAP_API_KEY,
//       },
//     });

//     const data = response.data;

//     if (
//       data.status === "OK" &&
//       data.rows?.[0]?.elements?.[0]?.status === "OK"
//     ) {
//       const distanceInMeters: number = data.rows[0].elements[0].distance.value;
//       const distanceInKm = Number((distanceInMeters / 1000).toFixed(3));

//       // < 1 km → show in meters, >= 1 km → show in km
//       const display =
//         distanceInMeters < 1000
//           ? `${distanceInMeters} m`
//           : `${distanceInKm} km`;

//       // Save to meeting if distance >= 1 meter
//       if (distanceInMeters >= 1 && meetingId) {
//         await Meeting.update(
//           { legDistance: display },
//           { where: { id: meetingId } }
//         );
//       }

//       return { meters: distanceInMeters, km: distanceInKm, display };
//     }

//     return { meters: 0, km: 0, display: "0 m" };
//   } catch (error) {
//     console.log("Distance API Error:", error);
//     return { meters: 0, km: 0, display: "0 m" };
//   }
// };