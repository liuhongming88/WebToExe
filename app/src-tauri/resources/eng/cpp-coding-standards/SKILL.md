---
name: cpp-coding-standards
description: 现代 C++（C++17/20/23）编码规范与代码评审要点：类型安全、资源安全、RAII、不可变优先、意图清晰。写新 C++、评审或重构既有 C++、在 C++ 项目里做架构决策时使用。
displayName: 现代 C++ 编码规范
version: "2.0.0"
---

# 现代 C++ 编码规范

面向 C++17/20/23 的工程实践要点，用于写新代码、评审与重构。
本技能为平台原创内容，**不复制任何第三方规范文本**；文中提到的外部资料仅作延伸阅读链接。

## 适用 / 不适用

**适用**
- 写新的 C++ 类、函数、模板
- 评审或重构既有 C++ 代码
- 在 C++ 项目里做架构 / 接口决策
- 统一团队的 C++ 风格
- 在语言特性之间做取舍（如 `enum` vs `enum class`、裸指针 vs 智能指针）

**不适用**
- 非 C++ 项目
- 无法引入现代特性的遗留 C 代码库
- 特定规范与硬件约束冲突的嵌入式 / 裸机场景（按需取舍）

## 六条贯穿性原则

1. **RAII 优先**：把资源生命周期绑定到对象生命周期，构造获取、析构释放，不手写 `new`/`delete` 配对。
2. **默认不可变**：先写 `const`/`constexpr`，把可变当例外。能用 `const&` 接收就不复制。
3. **类型安全**：让错误在编译期暴露——用类型系统、`enum class`、强类型别名，而不是运行期判断。
4. **表达意图**：名字、类型、接口要说明用途；能用语义类型（如 `Temperature`）就别用裸 `double`。
5. **最小复杂度**：简单才可能正确。能一行别三行，能局部别全局。
6. **值语义优先**：优先按值返回、用作用域对象；把所有权转移留给 `unique_ptr`/`move`，不靠裸指针传递。

## 接口与函数

- **接口要显式、强类型**：避免非 const 全局变量；不要用裸指针 / 引用转移所有权。
- **参数传递惯例**：廉价拷贝的类型（`int`、`double`、指针）按值传；其余用 `const&`；要修改入参才用 `&`；会消费（move 进去）的按值传。
- **返回值优于出参**：需要返回多个值时，返回一个 `struct`，而不是一串 `T&` 出参。
- **能 `constexpr` 就 `constexpr`**：编译期可求值的函数标 `constexpr`；不抛异常标 `noexcept`。
- **偏好纯函数**：无隐藏副作用、只依赖入参的函数更易测、易并行、易推理。

```cpp
// 接口清晰：强类型 + 不可变入参 + 按值返回
struct Temperature { double kelvin; };
Temperature boil(const Temperature& water);

// 弱接口：所有权不明、单位不明
double boil(double* temp);
```

```cpp
// 编译期求值 + 不抛
constexpr int factorial(int n) noexcept {
    return (n <= 1) ? 1 : n * factorial(n - 1);
}
static_assert(factorial(5) == 120);
```

## 类与所有权

- **有不变式用 `class`，成员独立可变用 `struct`**。
- **Rule of Zero**：能用编译器生成的特殊成员函数，就不要自己定义——用 `std::string`/`vector`/智能指针管理资源，五个特殊成员全部省掉。
- **Rule of Five**：一旦要自己管理资源（自己写析构 / 拷贝 / 移动），就必须把五个特殊成员一起考虑清楚。
- **基类析构**：要么 `public virtual`，要么 `protected` 非 virtual。
- **单参构造标 `explicit`**，避免隐式转换。
- **多态基类**抑制 public 拷贝 / 移动。
- **虚函数标 `virtual` / `override` / `final` 中恰好一个**。

```cpp
// Rule of Zero：资源交给成员类型，五个特殊成员全部默认
struct Employee {
    std::string name;
    std::string department;
    int id;
};
```

## 资源与指针

- **拥有所有权用 `std::unique_ptr`**，共享所有权（确有需要）用 `std::shared_ptr`；不要用裸指针表达所有权。
- **不要 `new`/`delete` 手工配对**；用 `std::make_unique` / `std::make_shared`。
- **容器遍历用范围 for**；需要索引再上传统 for。
- **不要返回指向局部对象的指针 / 引用**（悬垂）。

## 评审清单（逐条过）

- [ ] 资源是否都走 RAII？有没有手写 `new`/`delete` 或裸指针所有权？
- [ ] 能标 `const` / `constexpr` / `noexcept` 的地方标了吗？
- [ ] 接口是否强类型、意图清晰？有没有非 const 全局状态？
- [ ] 有没有该用值语义却用了指针 / 引用转移所有权？
- [ ] 特殊成员函数：是 Rule of Zero，还是完整 Rule of Five？
- [ ] 单参构造是否 `explicit`？基类析构是否 `virtual` / `protected`？
- [ ] 有没有返回局部对象的指针 / 引用？
- [ ] 错误处理：用异常还是错误码，团队是否一致？

## 常见反模式

- 返回 `T&&`（几乎总是错的）
- 用 `const T` 返回值（抑制移动语义）
- C 风格可变参数 / 宏函数替代模板
- 跨线程传递按引用捕获的 lambda
- 用裸 `enum` + 整型常量冒充强类型

## 延伸阅读

- ISO C++ Core Guidelines（延伸阅读，本技能未复制其文本）：
  https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines
- C++ 标准草案与 cppreference：https://en.cppreference.com/w/